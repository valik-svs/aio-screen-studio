# PawnIO module

`AMDFamily17.bin` is the signed PawnIO module for AMD Zen processors, taken
unchanged from the [PawnIO.Modules](https://github.com/namazso/PawnIO.Modules)
release 0.2.12 and licensed under LGPL-2.1. The daemon embeds it and loads it into the
PawnIO driver to read the CPU temperature (`daemon/src/cpu_temp.rs`).

The driver itself is not shipped: it comes with FanControl, LibreHardwareMonitor
or the standalone installer from https://pawnio.eu.
