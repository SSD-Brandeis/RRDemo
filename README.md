# RangeReduce: Interactive Demo

An interactive demo of *[RangeReduce: Query-Driven LSM Compactions](https://ieeexplore.ieee.org/document/11629347)*
(ICDE 2026).

**Live demo:** https://ssd-brandeis.github.io/RRDemo/

## Two ways to run

| Mode         | What runs                          | Where                         | Requirements            |
|--------------|------------------------------------|-------------------------------|-------------------------|
| Simulator    | A model of RocksDB and RangeReduce | In the browser                | None                    |
| Real RocksDB | RocksDB and RangeReduce, live      | On your machine, local server | Python 3.8+ (or Docker) |

Both engines run at the same time on the same machine, so their latency and throughput include contention. Nothing is saved between runs.

## Quick start

### Simulator

1. Open the [live demo](https://ssd-brandeis.github.io/RRDemo/), or open `index.html` locally.
2. Configure a workload, tune the LSM-tree, and click **Run workload**.

### Real RocksDB

1. Clone the repository.
   ```sh
   git clone https://github.com/SSD-Brandeis/RRDemo.git
   cd RRDemo
   ```
2. Start the local server. It opens http://localhost:8765.
   ```sh
   ./start.sh            # PORT=9000 ./start.sh for another port
   ```
3. On RangeReduce in Action section, set **Run on** to **Real RocksDB**, configure a workload, and click **Run workload**.

> [!NOTE]
> There is nothing to build: the executables (RangeReduce's RocksDB driver and the Tectonic
> workload generator) ship in `backend/bin/`.

## Platform support

| Platform               | `start.sh` uses                              | Requirements          |
|------------------------|----------------------------------------------|-----------------------|
| macOS, Apple Silicon   | Shipped binaries                             | Python 3.8+           |
| Linux, x86_64 or arm64 | Shipped binaries                             | Python 3.8+           |
| macOS, Intel           | Docker (built automatically)                 | Docker Desktop        |
| Windows                | `start.ps1` (Docker), or `./start.sh` in WSL | Docker Desktop or WSL |

If neither the shipped binaries nor Docker work on your machine, build the executables from source with `backend/build/build.sh`.

## Learn more

Read [backend/README.md](backend/README.md) for what a real run measures, how to run workloads from the command line, and how to build the executables from source.

## Citation

```bibtex
@inproceedings{Kaushik2026,
  author    = {Kaushik, Shubham and Athanassoulis, Manos and Sarkar, Subhadeep},
  title     = {{RangeReduce: Query-Driven LSM Compactions}},
  booktitle = {Proceedings of the IEEE International Conference on Data Engineering (ICDE)},
  pages     = {2601--2614},
  year      = {2026},
  doi       = {10.1109/ICDE65706.2026.00194}
}
```
