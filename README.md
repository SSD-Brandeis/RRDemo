# RangeReduce (demo)

An interactive demo for *[RangeReduce: Query-Driven LSM Compactions](https://ieeexplore.ieee.org/document/11629347)* (ICDE 2026).

## Run it

Open `index.html`, or the hosted page. The simulator runs in the browser, and **Run on → Real RocksDB**
replays the runs recorded in `data/runs/`.

To run any workload live on real RocksDB and RangeReduce, start the local server. Nothing needs to be
built or cloned; the executables ship in `backend/bin/`:

```sh
./start.sh          # macOS and Linux; falls back to Docker if there is no binary for your machine
```

```sh
docker run --rm -p 8765:8765 ghcr.io/ssd-brandeis/rrdemo     # anywhere with Docker
```

Then open http://localhost:8765. On Windows, run `start.ps1` (Docker) or use WSL. See
[backend/README.md](backend/README.md) for recording runs, what a run measures, and building the
executables from source.
