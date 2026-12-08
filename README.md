# RangeReduce (demo)

An interactive demo for *[RangeReduce: Query-Driven LSM Compactions](https://ieeexplore.ieee.org/document/11629347)* (ICDE 2026).

## Run it

Open `index.html`, or the hosted page. The simulator runs in the browser, and **Run on → Real RocksDB**
replays the runs recorded in `data/runs/`.

To run any workload live on real RocksDB and RangeReduce, start the local server. Nothing needs to be
built or cloned; the executables ship in `backend/bin/` for Apple Silicon Macs and for Linux (x86_64
and arm64). You need Python 3.8 or newer.

```sh
./start.sh          # opens http://localhost:8765
```

On an Intel Mac, `start.sh` builds and runs the demo in Docker instead (needs Docker Desktop). On
Windows, run `start.ps1` (Docker) or use `./start.sh` in WSL. See
[backend/README.md](backend/README.md) for recording runs, what a run measures, and building the
executables from source.
