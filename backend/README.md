# Real runs

The page's **Run on → Real RocksDB** option shows RocksDB and RangeReduce measured on the
real engines, not the in-browser simulator. A real run comes from one of two places:

- **Live**: `./start.sh` starts a local server (`server.py`) that serves the page, generates
  any workload with tectonic and runs both engines on it, streaming results to the page.
- **Recorded**: runs saved in `data/runs/`. The hosted page replays these when no local server
  is running. Every live run is saved there too (unless the server runs with `--no-save`), so you
  can commit the ones you want people to see.

## What ships here

| Path | What it is |
| --- | --- |
| `bin/<platform>/working_version` | RangeReduce's driver on its RocksDB 8.5 fork, with the trace patch. Static on Linux. |
| `bin/<platform>/tectonic-cli` | The tectonic workload generator. |
| `bin/<platform>/VERSION` | The exact commits each binary was built from. |
| `server.py` | Local server for live runs (Python 3 standard library only). |
| `rrdemo.py` | Records runs from the command line; `server.py` uses the same code. |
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

## Recording runs for the hosted page

```sh
python3 backend/rrdemo.py record --preset paper                       # 512 MB, the paper's default mix
python3 backend/rrdemo.py record --preset overlap -T 10 --rho 0.5
python3 backend/rrdemo.py record --size-mb 256 --rq 2000 --sel 0.02   # any mix and selectivity
python3 backend/rrdemo.py record --spec my.spec.json --label "My workload"
python3 backend/rrdemo.py grid backend/grid.json                     # a list of runs
```

Each writes `data/runs/<id>.json` and updates `data/runs/index.json`. The page matches the form's
settings to a recorded run, and lists every recorded run when none matches. Recording uses the
binaries for this machine (`--binary`/`--tectonic` to override) and runs the engines one after the
other.

## What a run records

For every range query: latency, entries read (stale versions and tombstones included), entries
returned, whether RangeReduce merged, the bytes it wrote back and the files it wrote. About 150
times over the run: compaction debt, SST bytes, live data, compaction/flush/RangeReduce writes,
count and time per operation type, and every live SST file (level, key range, size, entries,
tombstones). Space amplification is SST bytes over live entries × entry size.

The trace is raw on purpose: new plots can be drawn from existing runs without running them again.

## The workload

The form becomes a tectonic spec with the same shape as RangeReduce's `scripts/generate_specs.py`:
a load phase of unique inserts, then updates, deletes and range queries interleaved. Skewed range
queries start from Normal(0.5, 0.06) over the key range, so about 80% of them start in the middle
15% of the keys. Choose **Custom tectonic spec** to write any spec; it runs live only.
