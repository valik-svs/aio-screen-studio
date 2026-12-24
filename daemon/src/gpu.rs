//! Readings of an NVIDIA graphics card through NVML, the library `nvidia-smi`
//! itself is built on. Asking it costs a few calls into a loaded library; the
//! tool was a new process every time, and one that did not end stopped every
//! other sensor with it.
//!
//! NVML comes with the driver. Without it, or without an NVIDIA card, this
//! reports nothing and the panel shows "No data".

#[derive(Clone, Copy, Default, Debug, PartialEq)]
pub struct Reading {
    /// Percent.
    pub usage: f32,
    /// MHz.
    pub freq: f32,
    /// °C.
    pub temp: f32,
    /// Watts.
    pub power: f32,
}

#[cfg(windows)]
pub use imp::Gpu;

#[cfg(not(windows))]
pub struct Gpu;

#[cfg(not(windows))]
impl Gpu {
    pub fn new() -> Self {
        Gpu
    }
    pub fn read(&mut self) -> Option<Reading> {
        None
    }
    pub fn close(&mut self) {}
}

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;
    use std::os::raw::c_uint;
    use std::path::PathBuf;
    use std::time::{Duration, Instant};

    use libloading::os::windows::{Library, Symbol, LOAD_LIBRARY_SEARCH_SYSTEM32, LOAD_WITH_ALTERED_SEARCH_PATH};

    use super::Reading;

    /// How long to leave a library alone that is missing or stopped answering,
    /// as it does while the driver is being updated.
    const RETRY: Duration = Duration::from_secs(60);

    const OK: c_uint = 0;
    /// `NVML_TEMPERATURE_GPU` and `NVML_CLOCK_GRAPHICS`.
    const CORE: c_uint = 0;

    type Device = *mut c_void;
    type Plain = unsafe extern "C" fn() -> c_uint;
    type ByIndex = unsafe extern "C" fn(c_uint, *mut Device) -> c_uint;
    type Value = unsafe extern "C" fn(Device, *mut c_uint) -> c_uint;
    type ValueOf = unsafe extern "C" fn(Device, c_uint, *mut c_uint) -> c_uint;
    type Rates = unsafe extern "C" fn(Device, *mut Utilization) -> c_uint;

    #[repr(C)]
    #[derive(Default)]
    struct Utilization {
        gpu: c_uint,
        memory: c_uint,
    }

    struct Nvml {
        device: Device,
        shutdown: Symbol<Plain>,
        utilization: Symbol<Rates>,
        clock: Symbol<ValueOf>,
        temperature: Symbol<ValueOf>,
        power: Symbol<Value>,
        /// Last, so it outlives the symbols taken from it.
        _library: Library,
    }

    impl Nvml {
        fn open() -> Option<Nvml> {
            // SAFETY: the library comes from System32 or the driver's own
            // folder, and the signatures are those of nvml.h.
            unsafe {
                let library = Library::load_with_flags("nvml.dll", LOAD_LIBRARY_SEARCH_SYSTEM32).or_else(|error| {
                    // Where drivers before 2018 kept it.
                    let old = std::env::var_os("ProgramFiles").map(|p| PathBuf::from(p).join("NVIDIA Corporation\\NVSMI\\nvml.dll"));
                    match old.filter(|path| path.is_file()) {
                        Some(path) => Library::load_with_flags(path, LOAD_WITH_ALTERED_SEARCH_PATH),
                        None => Err(error),
                    }
                });
                let library = library.ok()?;
                let init: Symbol<Plain> = library.get(b"nvmlInit_v2\0").ok()?;
                let by_index: Symbol<ByIndex> = library.get(b"nvmlDeviceGetHandleByIndex_v2\0").ok()?;
                let shutdown = library.get(b"nvmlShutdown\0").ok()?;
                let utilization = library.get(b"nvmlDeviceGetUtilizationRates\0").ok()?;
                let clock = library.get(b"nvmlDeviceGetClockInfo\0").ok()?;
                let temperature = library.get(b"nvmlDeviceGetTemperature\0").ok()?;
                let power = library.get(b"nvmlDeviceGetPowerUsage\0").ok()?;
                if init() != OK {
                    return None;
                }
                // From here on dropping it shuts NVML down.
                let device = std::ptr::null_mut();
                let mut nvml = Nvml { device, shutdown, utilization, clock, temperature, power, _library: library };
                (by_index(0, &mut nvml.device) == OK).then_some(nvml)
            }
        }

        /// `None` when nothing could be read at all: the driver has gone.
        fn read(&self) -> Option<Reading> {
            // SAFETY: `device` came from this library, which is still loaded.
            unsafe {
                let one = |call: &dyn Fn(*mut c_uint) -> c_uint| {
                    let mut value = 0;
                    (call(&mut value) == OK).then_some(value as f32)
                };
                let mut rates = Utilization::default();
                let usage = ((self.utilization)(self.device, &mut rates) == OK).then_some(rates.gpu as f32);
                let freq = one(&|v| (self.clock)(self.device, CORE, v));
                let temp = one(&|v| (self.temperature)(self.device, CORE, v));
                // Milliwatts; some cards have no such sensor.
                let power = one(&|v| (self.power)(self.device, v)).map(|mw| mw / 1000.0);
                if usage.is_none() && freq.is_none() && temp.is_none() && power.is_none() {
                    return None;
                }
                Some(Reading {
                    usage: usage.unwrap_or(0.0),
                    freq: freq.unwrap_or(0.0),
                    temp: temp.unwrap_or(0.0),
                    power: power.unwrap_or(0.0),
                })
            }
        }
    }

    impl Drop for Nvml {
        fn drop(&mut self) {
            // SAFETY: paired with the nvmlInit_v2 of `open`.
            unsafe {
                (self.shutdown)();
            }
        }
    }

    pub struct Gpu {
        nvml: Option<Nvml>,
        failed: Option<Instant>,
    }

    impl Gpu {
        pub fn new() -> Self {
            Gpu { nvml: None, failed: None }
        }

        pub fn read(&mut self) -> Option<Reading> {
            if self.nvml.is_none() {
                if self.failed.is_some_and(|at| at.elapsed() < RETRY) {
                    return None;
                }
                self.nvml = Nvml::open();
            }
            let reading = self.nvml.as_ref().and_then(Nvml::read);
            if reading.is_none() {
                self.nvml = None;
                self.failed = Some(Instant::now());
            }
            reading
        }

        /// Lets go of the driver while no reading is wanted.
        pub fn close(&mut self) {
            self.nvml = None;
        }
    }
}
