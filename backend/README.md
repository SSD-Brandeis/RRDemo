# Real runs

**Run on → Real RocksDB** runs a workload on real RocksDB and on RangeReduce (or another design from the paper) instead of the in-browser simulator. This folder holds everything that needs: a local server, the two executables, and a command-line runner.

## How a run works

1. `./start.sh` starts `server.py`, a local server that serves the page and a small API.
2. The page sends the workload settings. The server turns them into a tectonic spec and generates
   the workload with `tectonic-cli`.
3. RocksDB and the compared design run the workload at the same time, each writing a trace.
   Every design is the same `working_version` binary with the flags the paper's experiments used:

   | Design              | Flags                                    |
   |---------------------|------------------------------------------|
   | RocksDB             | none (range-query compaction off)        |
   | Merge-on-Scan       | `--rq 1 --lb 0 --re 0 --epl 0`           |
   | File-Size-Aware MoS | `--rq 1 --lb 0 --re 0`                   |
   | Bounded-Merge       | `--rq 1 --lb 1/T --re 0`                 |
   | RangeReduce         | `--rq 1 --lb 1/T --re 1` (the default)   |

   `--lb` is the RangeReduceRatio ρ: 1/T unless another value is set in **Tuning LSM** (or with `--rho`).

4. The server streams the traces to the page as they grow.
5. When the run ends, stops or fails, its temporary folder (workload, both databases, traces) is
   deleted. Results live only in the page, until the next run or a reload.

The hosted page has no server, so there the option only explains how to start one.

## Contents

| Path                                                  | What it is                                                                 |
|-------------------------------------------------------|----------------------------------------------------------------------------|
| `bin/<platform>/working_version`                      | RangeReduce's driver on its RocksDB 8.5 fork, with the trace patch. Static on Linux. |
| `bin/<platform>/tectonic-cli`                         | The tectonic workload generator.                                           |
| `bin/<platform>/VERSION`                              | The exact commits each binary was built from.                              |
| `server.py`                                           | The local server (Python 3 standard library only).                         |
| `rrdemo.py`                                           | The command-line runner; `server.py` uses the same code.                   |
| `driver/trace_sampler.h`, `driver/run_workload.patch` | The trace added to the driver. Off unless `RR_TRACE` is set.               |
| `build/build.sh`                                      | Builds both binaries from pinned commits.                                  |
| `build/Dockerfile.source`                             | The same build, in Docker.                                                 |

Platforms: `darwin-arm64`, `linux-x86_64` and `linux-arm64`.

## Running from the page

1. Start the server from the repository root.
   ```sh
   ./start.sh                  # opens http://localhost:8765
   PORT=9000 ./start.sh        # another port
   ```
   `start.sh` uses the binaries for your platform. Without them (Intel Macs), it runs
   `docker build -t rrdemo .` and `docker run -p 8765:8765 rrdemo`; the first build downloads
   Python's base image from Docker Hub. On Windows, use `start.ps1` (Docker) or `./start.sh` in WSL.
2. In the **RangeReduce in Action** section, set **Run on** to **Real RocksDB**, configure a
   workload, and click **Run workload**.

## Running from the command line

```sh
python3 backend/rrdemo.py run --preset paper                        # 512 MB, the paper's default mix
python3 backend/rrdemo.py run --size-mb 64 --rq 300 --sel 0.1 -T 4  # any mix and selectivity
python3 backend/rrdemo.py run --size-mb 64 --rq 300 --compare fsmos # RocksDB vs another design
python3 backend/rrdemo.py run --spec my.spec.json                   # any tectonic spec
```

The runner uses the same binaries and the same steps as the page: it runs RocksDB and the compared design at the same time, prints a comparison, and deletes everything.

| Option                    | Effect                                                     |
|---------------------------|------------------------------------------------------------|
| `--compare <design>`      | `rangereduce` (default), `blind` (Merge-on-Scan), `fsmos`, or `bounded`. |
| `--out run.json`          | Keep the run's data in a file of your choosing.            |
| `--binary`, `--tectonic`  | Use other executables than the ones in `bin/<platform>/`.  |
| `--samples N`             | Sample the trees and counters N times (default 150).       |
| `RRDEMO_WORK=<dir>`       | Put temporary run folders in `<dir>` instead of `backend/work/`. |

`python3 backend/rrdemo.py run --help` lists every workload and LSM-tree option.

## What a run records

**For every range query:** latency; entries read, stale versions and tombstones included; entries
returned; whether the design merged on it; the bytes it wrote back and the files it wrote.

**About 150 times over the run:** compaction debt, SST bytes, live data, data written by
compactions, flushes and range queries, count and time per operation type, and every live SST file
(level, key range, size, entries, tombstones).

**Definitions:**
- *Space amplification:* SST bytes / (live entries × entry size).
- *Compaction debt:* data in every level above the deepest non-empty one, as in the paper.

**Caveat:** the two engines share the machine, so latency and throughput include some contention.
Counts (entries read, bytes written, debt, space amplification) are not affected.

The trace is raw on purpose, so more of the paper's plots can be added to the page without changing
the driver.

## Workloads

- **Form:** the settings become a tectonic spec shaped like RangeReduce's
  `scripts/generate_specs.py`: a load phase of unique inserts, then updates, deletes and range
  queries interleaved.
- **Skewed range queries:** start keys follow Normal(0.5, 0.06) over the key range, so about 80% of
  queries start in the middle 15% of the keys.
- **Custom phases…:** each phase adds new data, updates, deletes, point queries and range queries,
  and becomes one tectonic group (`tectonicOf` in `js/real.js`).
- **Hand-written spec:** use the command line, `rrdemo.py run --spec my.spec.json`.

## Building the executables

The binaries in `bin/` come from the **Build binaries** workflow: it builds them on GitHub's runners
with `build/build.sh`, checks each one on a small workload, and commits it here. To build locally
(last resort):

- **Natively:** puts both binaries in `backend/bin/<platform>/`. Needs git, cmake, a C++20 compiler
  and Rust (cargo).
  ```sh
  backend/build/build.sh            # JOBS=8 backend/build/build.sh to limit parallel jobs
  ```
- **In Docker:** builds both binaries from source inside the image, then runs the demo.
  ```sh
  docker build -f backend/build/Dockerfile.source -t rrdemo .
  docker run --rm -p 8765:8765 rrdemo
  ```
