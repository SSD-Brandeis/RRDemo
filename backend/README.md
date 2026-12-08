# Real runs

The page's **Run on → Real RocksDB** option runs RocksDB and RangeReduce on the real engines, not
the in-browser simulator. `./start.sh` starts a local server (`server.py`) that serves the page,
generates the workload with tectonic, runs both engines on it and streams the results to the page.

Nothing is kept. Each run works in a temporary folder under `backend/work/` (the workload, both
databases and the traces), and the folder is deleted when the run ends, stops or fails. The results
exist only in the page, until the next run or a reload. The hosted page has no server, so there the
option only explains how to start one.

## What ships here

| Path | What it is |
| --- | --- |
| `bin/<platform>/working_version` | RangeReduce's driver on its RocksDB 8.5 fork, with the trace patch. Static on Linux. |
| `bin/<platform>/tectonic-cli` | The tectonic workload generator. |
| `bin/<platform>/VERSION` | The exact commits each binary was built from. |
| `server.py` | Local server for live runs (Python 3 standard library only). |
| `rrdemo.py` | Runs a workload on both engines from the command line; `server.py` uses the same code. |
| `driver/trace_sampler.h`, `driver/run_workload.patch` | The trace added to the driver. It does nothing unless `RR_TRACE` is set. |
| `build/build.sh` | Builds both binaries from pinned commits (last resort; CI uses it). |
| `build/Dockerfile.source` | The same build, in Docker. |

Platforms: `darwin-arm64`, `linux-x86_64` and `linux-arm64`. They come from the **Build binaries**
workflow, which builds on GitHub's runners, checks each binary on a small workload and commits it
here. Intel Macs and Windows use Docker, built locally from this repo.

## Running it

```sh
./start.sh                  # native binaries if present, otherwise Docker; opens http://localhost:8765
./start.sh --sequential     # make "one after the other" the default for live runs
PORT=9000 ./start.sh        # another port
```

Without native binaries, `start.sh` runs `docker build -t rrdemo .` and `docker run -p 8765:8765 rrdemo`
(the first build downloads Python's base image from Docker Hub). On Windows, use `start.ps1` (Docker)
or WSL with `./start.sh`. The page can also choose per run whether the engines run together or one
after the other.

Side by side is faster and nicer to watch, but the two engines share the machine, so latency and
throughput include contention. Counts (entries read, bytes written, debt, space amplification)
are not affected. Use `--sequential` for runs you want to quote timings from.

## Running a workload from the command line

```sh
python3 backend/rrdemo.py run --preset paper                        # 512 MB, the paper's default mix
python3 backend/rrdemo.py run --size-mb 64 --rq 300 --sel 0.1 -T 4  # any mix and selectivity
python3 backend/rrdemo.py run --spec my.spec.json                   # any tectonic spec
```

It runs both engines one after the other (`--parallel` for both at once) with the binaries for this
machine (`--binary`/`--tectonic` to override), prints a comparison, and deletes everything. Add
`--out run.json` if you want the run's data in a file of your choosing.

## What a run records

For every range query: latency, entries read (stale versions and tombstones included), entries
returned, whether RangeReduce merged, the bytes it wrote back and the files it wrote. About 150
times over the run: compaction debt, SST bytes, live data, compaction/flush/RangeReduce writes,
count and time per operation type, and every live SST file (level, key range, size, entries,
tombstones). Space amplification is SST bytes over live entries × entry size.

The trace is raw on purpose, so more of the paper's plots can be added to the page without changing
the driver.

## The workload

The form becomes a tectonic spec with the same shape as RangeReduce's `scripts/generate_specs.py`:
a load phase of unique inserts, then updates, deletes and range queries interleaved. Skewed range
queries start from Normal(0.5, 0.06) over the key range, so about 80% of them start in the middle
15% of the keys. Choose **Custom tectonic spec** to write any spec; it runs live only.
