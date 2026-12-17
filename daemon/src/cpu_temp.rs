//! CPU temperature through PawnIO (https://pawnio.eu), the signed kernel driver
//! FanControl and LibreHardwareMonitor install. Windows has no standard API for
//! the die temperature, so without PawnIO this reports nothing and the panel
//! shows "No data".
//!
//! PawnIO runs small signed modules; `AMDFamily17.bin` (Zen 1–5, unchanged from
//! the PawnIO.Modules release, LGPL-2.1) reads the SMN register holding Tctl.
//! The driver lets an unelevated process do that, so the daemon needs no admin.

#[cfg(windows)]
pub use imp::CpuTemp;

#[cfg(not(windows))]
pub struct CpuTemp;

#[cfg(not(windows))]
impl CpuTemp {
    pub fn new() -> Self {
        CpuTemp
    }
    pub fn read(&mut self) -> Option<f32> {
        None
    }
}

/// Tctl from the raw `THM_TCON_CUR_TMP` value: bits 31:21 in 1/8 °C, and bit 19
/// selects the −49 °C range some parts use.
pub fn tctl_from_raw(raw: u32) -> f32 {
    let mut t = (raw >> 21) as f32 * 0.125;
    if raw & 0x8_0000 != 0 {
        t -= 49.0;
    }
    t
}

/// Early Zen parts report Tctl with a fixed offset over the real die
/// temperature (AMD's numbers, as LibreHardwareMonitor uses them).
pub fn tctl_offset(brand: &str) -> f32 {
    const OFFSETS: &[(&str, f32)] = &[
        ("1600X", 20.0),
        ("1700X", 20.0),
        ("1800X", 20.0),
        ("2700X", 10.0),
        ("1900X", 27.0),
        ("1920X", 27.0),
        ("1950X", 27.0),
        ("2920X", 27.0),
        ("2950X", 27.0),
        ("2970WX", 27.0),
        ("2990WX", 27.0),
    ];
    OFFSETS
        .iter()
        .find(|(model, _)| brand.contains(model))
        .map(|(_, offset)| *offset)
        .unwrap_or(0.0)
}

#[cfg(windows)]
mod imp {
    use std::ffi::{c_char, c_void, CString};
    use std::path::PathBuf;
    use std::time::{Duration, Instant};

    use libloading::Library;

    const MODULE: &[u8] = include_bytes!("../assets/pawnio/AMDFamily17.bin");
    const THM_TCON_CUR_TMP: u64 = 0x0005_9800;
    /// A machine without PawnIO stays without it; don't retry every poll.
    const RETRY: Duration = Duration::from_secs(30);

    type Open = unsafe extern "system" fn(*mut *mut c_void) -> i32;
    type Load = unsafe extern "system" fn(*mut c_void, *const u8, usize) -> i32;
    type Execute = unsafe extern "system" fn(
        *mut c_void,
        *const c_char,
        *const u64,
        usize,
        *mut u64,
        usize,
        *mut usize,
    ) -> i32;
    type Close = unsafe extern "system" fn(*mut c_void) -> i32;

    struct Session {
        // Kept alive for the function pointers below.
        _lib: Library,
        handle: *mut c_void,
        execute: Execute,
        close: Close,
        offset: f32,
    }

    // The handle is only used from the telemetry thread that owns the reader.
    unsafe impl Send for Session {}

    impl Drop for Session {
        fn drop(&mut self) {
            unsafe {
                (self.close)(self.handle);
            }
        }
    }

    pub struct CpuTemp {
        session: Option<Session>,
        last_attempt: Option<Instant>,
    }

    impl CpuTemp {
        pub fn new() -> Self {
            CpuTemp {
                session: None,
                last_attempt: None,
            }
        }

        pub fn read(&mut self) -> Option<f32> {
            if self.session.is_none() {
                if self.last_attempt.is_some_and(|t| t.elapsed() < RETRY) {
                    return None;
                }
                self.last_attempt = Some(Instant::now());
                self.session = open();
            }
            let session = self.session.as_ref()?;
            match read_smn(session, THM_TCON_CUR_TMP) {
                Some(raw) => {
                    let t = super::tctl_from_raw(raw) - session.offset;
                    // A zero or absurd reading means the module isn't talking to
                    // a real sensor; report nothing rather than a wrong number.
                    (t > 0.0 && t < 150.0).then_some(t)
                }
                None => {
                    // Driver gone (uninstalled, updated): reopen later.
                    self.session = None;
                    None
                }
            }
        }
    }

    fn read_smn(session: &Session, address: u64) -> Option<u32> {
        let name = CString::new("ioctl_read_smn").ok()?;
        let mut out = [0u64; 1];
        let mut returned = 0usize;
        let hr = unsafe {
            (session.execute)(
                session.handle,
                name.as_ptr(),
                &address,
                1,
                out.as_mut_ptr(),
                1,
                &mut returned,
            )
        };
        (hr >= 0 && returned >= 1).then_some(out[0] as u32)
    }

    fn open() -> Option<Session> {
        let (vendor, family, brand) = cpu_identity();
        if vendor != "AuthenticAMD" || family < 0x17 {
            return None;
        }
        let lib = load_library()?;
        unsafe {
            let open: Open = *lib.get(b"pawnio_open\0").ok()?;
            let load: Load = *lib.get(b"pawnio_load\0").ok()?;
            let execute: Execute = *lib.get(b"pawnio_execute\0").ok()?;
            let close: Close = *lib.get(b"pawnio_close\0").ok()?;
            let mut handle = std::ptr::null_mut();
            if open(&mut handle) < 0 || handle.is_null() {
                return None;
            }
            let session = Session {
                _lib: lib,
                handle,
                execute,
                close,
                offset: super::tctl_offset(&brand),
            };
            if load(handle, MODULE.as_ptr(), MODULE.len()) < 0 {
                return None; // Session drop closes the handle.
            }
            Some(session)
        }
    }

    fn load_library() -> Option<Library> {
        let mut candidates: Vec<PathBuf> = Vec::new();
        for var in ["ProgramFiles", "ProgramW6432"] {
            if let Some(dir) = std::env::var_os(var) {
                candidates.push(PathBuf::from(dir).join("PawnIO").join("PawnIOLib.dll"));
            }
        }
        candidates
            .into_iter()
            .filter(|path| path.is_file())
            .find_map(|path| unsafe { Library::new(path).ok() })
    }

    /// Vendor string, display family and brand string from CPUID.
    fn cpu_identity() -> (String, u32, String) {
        // `__cpuid` became safe in Rust 1.87; older toolchains still need unsafe.
        #[cfg(target_arch = "x86_64")]
        #[allow(unused_unsafe)]
        unsafe {
            use std::arch::x86_64::__cpuid;
            let leaf0 = __cpuid(0);
            let mut vendor = Vec::with_capacity(12);
            for reg in [leaf0.ebx, leaf0.edx, leaf0.ecx] {
                vendor.extend_from_slice(&reg.to_le_bytes());
            }
            let eax = __cpuid(1).eax;
            let base = (eax >> 8) & 0xf;
            let family = if base == 0xf { base + ((eax >> 20) & 0xff) } else { base };
            let mut brand = Vec::with_capacity(48);
            if __cpuid(0x8000_0000).eax >= 0x8000_0004 {
                for leaf in 0x8000_0002..=0x8000_0004u32 {
                    let r = __cpuid(leaf);
                    for reg in [r.eax, r.ebx, r.ecx, r.edx] {
                        brand.extend_from_slice(&reg.to_le_bytes());
                    }
                }
            }
            (
                String::from_utf8_lossy(&vendor).into_owned(),
                family,
                String::from_utf8_lossy(&brand).trim_matches(char::from(0)).trim().to_string(),
            )
        }
        #[cfg(not(target_arch = "x86_64"))]
        {
            (String::new(), 0, String::new())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_tctl() {
        // Readings taken on a Ryzen 7 7800X3D.
        // Both have the range-select bit set, so they read 49 °C lower.
        assert_eq!(tctl_from_raw(0x67BB_0000), 54.625);
        assert_eq!(tctl_from_raw(0x671B_0000), 54.0);
        assert_eq!(tctl_from_raw(400 << 21), 50.0);
    }

    /// Needs an AMD Zen CPU with PawnIO installed: `cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn real_cpu_temp_smoke() {
        let mut reader = CpuTemp::new();
        let t = reader.read().expect("no CPU temperature through PawnIO");
        println!("CPU temperature: {t:.1} °C");
        assert!((15.0..110.0).contains(&t));
    }

    #[test]
    fn offsets_only_for_early_parts() {
        assert_eq!(tctl_offset("AMD Ryzen 7 1800X Eight-Core Processor"), 20.0);
        assert_eq!(tctl_offset("AMD Ryzen 7 7800X3D 8-Core Processor"), 0.0);
    }
}
