// trace_sampler.h — records a run of the RangeReduce driver as JSON lines, for
// the demo page. It does nothing unless the RR_TRACE environment variable names
// an output file, so normal experiments are unaffected.
//
//   RR_TRACE=trace.jsonl         where to write the trace
//   RR_TRACE_SAMPLES=150         about how many samples to take over the run
//
// Lines written (one JSON object per line):
//   {"type":"meta",...}                         once, at the start
//   {"type":"sample","op":N,...}                every total/RR_TRACE_SAMPLES ops
//   {"type":"rq","op":N,"read":..,"ret":..,"ns":..,"rr":0|1,"rrw":B,"new":[..]}
//                                               one per range query
//   {"type":"end",...} / {"type":"settled",...} after the last op, and again once
//                                               background work has finished
//
// A sample holds RocksDB tickers, DB properties, the count and total time of
// each operation type so far (I, U, D, Q, S, R), and every live SST file as
// [level, [[file number, smallest key (hex), largest key (hex), size, entries,
// deletions], ...]].
//
// For a range query, "read" is the entries the merging iterator read (stale
// versions and tombstones included), "ret" the entries it returned, "rrw" the
// bytes RangeReduce wrote back, and "new" the files it wrote. Background work is
// paused while RangeReduce runs, so files that appear during that query are its
// own.
#pragma once

#include <rocksdb/db.h>
#include <rocksdb/metadata.h>
#include <rocksdb/options.h>
#include <rocksdb/statistics.h>

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <string>
#include <thread>
#include <vector>

class TraceSampler {
 public:
  bool enabled() const { return out_ != nullptr; }

  // Call after configOptions(), before DB::Open().
  void Configure(rocksdb::Options* options) {
    const char* path = std::getenv("RR_TRACE");
    if (path == nullptr || *path == '\0') return;
    out_ = std::fopen(path, "w");
    if (out_ == nullptr) {
      std::perror("RR_TRACE");
      return;
    }
    if (const char* s = std::getenv("RR_TRACE_SAMPLES")) {
      samples_ = std::max(10L, std::atol(s));
    }
    if (!options->statistics) options->statistics = rocksdb::CreateDBStatistics();
    stats_ = options->statistics;
  }

  // Call once the DB is open and the number of operations is known.
  void Start(rocksdb::DB* db, size_t total_ops) {
    if (!enabled()) return;
    db_ = db;
    total_ = total_ops;
    every_ = std::max<size_t>(1, total_ops / static_cast<size_t>(samples_));
    t0_ = last_tick_ = Clock::now();
    std::fprintf(out_, "{\"type\":\"meta\",\"total_ops\":%zu,\"every\":%zu}\n",
                 total_, every_);
    Sample(0, "sample");
  }

  void BeginRangeQuery() {
    if (!enabled()) return;
    before_ = LiveFileNumbers();
    rr_write0_ = Ticker(rocksdb::RANGEREDUCE_FILE_WRITE_BYTES);
    rq_t0_ = Clock::now();
  }

  // ops_done counts this range query.
  void EndRangeQuery(size_t ops_done, uint64_t keys_read,
                     uint64_t keys_returned, bool did_run_rr) {
    if (!enabled()) return;
    const long long ns = std::chrono::duration_cast<std::chrono::nanoseconds>(
                             Clock::now() - rq_t0_)
                             .count();
    const uint64_t rrw =
        Ticker(rocksdb::RANGEREDUCE_FILE_WRITE_BYTES) - rr_write0_;
    std::fprintf(out_,
                 "{\"type\":\"rq\",\"op\":%zu,\"read\":%llu,\"ret\":%llu,"
                 "\"ns\":%lld,\"rr\":%d,\"rrw\":%llu,\"new\":[",
                 ops_done, U(keys_read), U(keys_returned), ns,
                 did_run_rr ? 1 : 0, U(rrw));
    if (did_run_rr) {
      bool first = true;
      for (uint64_t n : LiveFileNumbers()) {
        if (std::binary_search(before_.begin(), before_.end(), n)) continue;
        std::fprintf(out_, first ? "%llu" : ",%llu", U(n));
        first = false;
      }
    }
    std::fputs("]}\n", out_);
  }

  // Call after every operation with the number of operations done so far and
  // the operation's letter. The time since the previous call is charged to it.
  void Tick(size_t ops_done, char op) {
    if (!enabled()) return;
    const auto now = Clock::now();
    const int i = OpIndex(op);
    if (i >= 0) {
      op_count_[i]++;
      op_ns_[i] += static_cast<uint64_t>(
          std::chrono::duration_cast<std::chrono::nanoseconds>(now - last_tick_)
              .count());
    }
    last_tick_ = now;
    if (ops_done % every_ == 0) Sample(ops_done, "sample");
  }

  // Call after the last operation, while the DB is still open.
  void Finish(size_t ops_done) {
    if (!enabled()) return;
    Sample(ops_done, "end");
    WaitForBackgroundWork();
    Sample(ops_done, "settled");
    std::fclose(out_);
    out_ = nullptr;
  }

 private:
  using Clock = std::chrono::steady_clock;
  static unsigned long long U(uint64_t v) {
    return static_cast<unsigned long long>(v);
  }

  static int OpIndex(char op) {
    switch (op) {
      case 'I': return 0;
      case 'U': return 1;
      case 'D': return 2;
      case 'Q': return 3;
      case 'S': return 4;
      case 'R': return 5;
      default: return -1;
    }
  }

  std::vector<uint64_t> LiveFileNumbers() {
    rocksdb::ColumnFamilyMetaData md;
    db_->GetColumnFamilyMetaData(&md);
    std::vector<uint64_t> v;
    for (const auto& lv : md.levels)
      for (const auto& f : lv.files) v.push_back(f.file_number);
    std::sort(v.begin(), v.end());
    return v;
  }

  uint64_t Prop(const char* name) {
    uint64_t v = 0;
    db_->GetIntProperty(name, &v);
    return v;
  }

  uint64_t Ticker(rocksdb::Tickers t) {
    return stats_ ? stats_->getTickerCount(t) : 0;
  }

  void Hex(const std::string& s) {
    static const char* d = "0123456789abcdef";
    std::fputc('"', out_);
    for (unsigned char c : s) {
      std::fputc(d[c >> 4], out_);
      std::fputc(d[c & 15], out_);
    }
    std::fputc('"', out_);
  }

  void Sample(size_t ops_done, const char* type) {
    const long long ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                             Clock::now() - t0_)
                             .count();
    std::fprintf(
        out_,
        "{\"type\":\"%s\",\"op\":%zu,\"t_ms\":%lld,"
        "\"tick\":{\"compact_read\":%llu,\"compact_write\":%llu,"
        "\"flush_write\":%llu,\"rr_write\":%llu,\"rr_files\":%llu,"
        "\"user_write\":%llu},"
        "\"prop\":{\"pending_compaction\":%llu,\"total_sst\":%llu,"
        "\"live_sst\":%llu,\"live_data\":%llu,\"num_keys\":%llu,"
        "\"running_compactions\":%llu},",
        type, ops_done, ms, U(Ticker(rocksdb::COMPACT_READ_BYTES)),
        U(Ticker(rocksdb::COMPACT_WRITE_BYTES)),
        U(Ticker(rocksdb::FLUSH_WRITE_BYTES)),
        U(Ticker(rocksdb::RANGEREDUCE_FILE_WRITE_BYTES)),
        U(Ticker(rocksdb::RANGEREDUCE_FILE_FLUSH_COUNT)),
        U(Ticker(rocksdb::BYTES_WRITTEN)),
        U(Prop("rocksdb.estimate-pending-compaction-bytes")),
        U(Prop("rocksdb.total-sst-files-size")),
        U(Prop("rocksdb.live-sst-files-size")),
        U(Prop("rocksdb.estimate-live-data-size")),
        U(Prop("rocksdb.estimate-num-keys")),
        U(Prop("rocksdb.num-running-compactions")));

    std::fputs("\"ops\":{", out_);
    static const char* kOps = "IUDQSR";
    for (int i = 0; i < 6; i++)
      std::fprintf(out_, "%s\"%c\":[%llu,%llu]", i ? "," : "", kOps[i],
                   U(op_count_[i]), U(op_ns_[i]));
    std::fputs("},\"levels\":[", out_);

    rocksdb::ColumnFamilyMetaData md;
    db_->GetColumnFamilyMetaData(&md);
    bool first_level = true;
    for (const auto& lv : md.levels) {
      if (lv.files.empty()) continue;
      std::fprintf(out_, first_level ? "[%d,[" : ",[%d,[", lv.level);
      first_level = false;
      bool first_file = true;
      for (const auto& f : lv.files) {
        std::fputs(first_file ? "[" : ",[", out_);
        first_file = false;
        std::fprintf(out_, "%llu,", U(f.file_number));
        Hex(f.smallestkey);
        std::fputc(',', out_);
        Hex(f.largestkey);
        std::fprintf(out_, ",%llu,%llu,%llu]", U(f.size), U(f.num_entries),
                     U(f.num_deletions));
      }
      std::fputs("]]", out_);
    }
    std::fputs("]}\n", out_);
    std::fflush(out_);
  }

  // Waits (up to 10 minutes) until no flush or compaction is pending or running.
  void WaitForBackgroundWork() {
    const auto deadline = Clock::now() + std::chrono::minutes(10);
    while (Clock::now() < deadline) {
      if (Prop("rocksdb.compaction-pending") == 0 &&
          Prop("rocksdb.num-running-compactions") == 0 &&
          Prop("rocksdb.mem-table-flush-pending") == 0 &&
          Prop("rocksdb.num-running-flushes") == 0)
        return;
      std::this_thread::sleep_for(std::chrono::milliseconds(20));
    }
  }

  std::FILE* out_ = nullptr;
  rocksdb::DB* db_ = nullptr;
  std::shared_ptr<rocksdb::Statistics> stats_;
  long samples_ = 150;
  size_t total_ = 0, every_ = 1;
  Clock::time_point t0_, rq_t0_, last_tick_;
  std::vector<uint64_t> before_;
  uint64_t rr_write0_ = 0;
  uint64_t op_count_[6] = {0, 0, 0, 0, 0, 0};
  uint64_t op_ns_[6] = {0, 0, 0, 0, 0, 0};
};
