//! Serial transport for the AIO screen (USB CDC ACM).

use std::io::{Read, Write};
use std::time::{Duration, Instant};

use serialport::{available_ports, ClearBuffer, SerialPort, SerialPortType};

use crate::protocol;

pub const AIO_VID: u16 = 0x1F3A;
pub const SIZE: u32 = 320;

/// How long the panel may take to accept what is written to it.
const WRITE_LIMIT: Duration = Duration::from_millis(1000);
/// The pause that ends an answer from the panel.
const READ_PAUSE: Duration = Duration::from_millis(100);

pub fn find_port() -> Option<String> {
    for p in available_ports().ok()? {
        if let SerialPortType::UsbPort(info) = p.port_type {
            if info.vid == AIO_VID {
                return Some(p.port_name);
            }
        }
    }
    None
}

pub struct Device {
    port: Option<Box<dyn SerialPort>>,
    name: String,
    pub firmware: Option<String>,
    pub resolution: Option<(u32, u32)>,
    pub brightness: u8,
}

impl Device {
    /// A device with no port behind it, for tests that need `Some(Device)` in
    /// the daemon's state without hardware. Writes to it go nowhere: `write_all`
    /// already does nothing when `port` is `None`.
    #[cfg(test)]
    pub fn offline(name: &str) -> Self {
        Self {
            port: None,
            name: name.to_string(),
            firmware: Some("offline".into()),
            resolution: None,
            brightness: 255,
        }
    }

    pub fn open(name: &str) -> std::io::Result<Self> {
        let mut p = serialport::new(name, 9600)
            // Long timeout: frame writes are a few KB over USB; a short timeout would
            // truncate a frame mid-write and crash the dumb decoder. Reads set
            // their own.
            .timeout(WRITE_LIMIT)
            .open()?;
        let _ = p.set_baud_rate(1_000_000);
        std::thread::sleep(Duration::from_millis(60));
        Ok(Self {
            port: Some(p),
            name: name.to_string(),
            firmware: None,
            resolution: None,
            brightness: 255,
        })
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    fn write_all(&mut self, data: &[u8]) -> std::io::Result<()> {
        if let Some(p) = self.port.as_mut() {
            p.write_all(data)?;
            // Wait for the queue to drain, which paces the stream, but not with
            // `flush`: on Windows that is FlushFileBuffers, which ignores the
            // time-out and never returns if the panel stops reading. Every
            // command would then hang behind the lock on the device.
            let deadline = Instant::now() + WRITE_LIMIT;
            while p.bytes_to_write()? > 0 {
                if Instant::now() >= deadline {
                    let _ = p.clear(ClearBuffer::Output);
                    return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "the panel stopped reading"));
                }
                std::thread::sleep(Duration::from_millis(1));
            }
        }
        Ok(())
    }

    pub fn init(&mut self, brightness: u8) -> std::io::Result<()> {
        for cmd in [protocol::CMD_FW_VERSION, protocol::CMD_RESOLUTION] {
            self.write_all(&protocol::packet(cmd, &[0x01]))?;
            std::thread::sleep(Duration::from_millis(30));
        }
        self.write_all(&protocol::packet(protocol::CMD_BRIGHTNESS, &[brightness]))?;
        std::thread::sleep(Duration::from_millis(30));
        self.brightness = brightness;
        self.firmware = Some(self.query_firmware());
        self.resolution = self.query_resolution();
        Ok(())
    }

    pub fn set_brightness(&mut self, v: u8) -> std::io::Result<()> {
        self.write_all(&protocol::packet(protocol::CMD_BRIGHTNESS, &[v]))?;
        self.brightness = v;
        Ok(())
    }

    pub fn send_frame(&mut self, access_unit: &[u8]) -> std::io::Result<()> {
        self.write_all(&protocol::packet(protocol::CMD_FRAME, access_unit))
    }

    fn read_raw(&mut self, timeout: Duration) -> Vec<u8> {
        let Some(p) = self.port.as_mut() else {
            return Vec::new();
        };
        let _ = p.clear(ClearBuffer::Input);
        let _ = p.set_timeout(READ_PAUSE);
        let deadline = Instant::now() + timeout;
        let mut buf = Vec::new();
        let mut chunk = [0u8; 64];
        while Instant::now() < deadline {
            match p.read(&mut chunk) {
                Ok(0) => {
                    if !buf.is_empty() {
                        break;
                    }
                }
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
                // Nothing for a moment: the answer is over, or has not begun.
                Err(e) if e.kind() == std::io::ErrorKind::TimedOut && buf.is_empty() => {}
                Err(_) => break,
            }
        }
        let _ = p.set_timeout(WRITE_LIMIT);
        buf
    }

    pub fn query_firmware(&mut self) -> String {
        let _ = self.write_all(&protocol::packet(protocol::CMD_FW_VERSION, &[0x01]));
        let data = self.read_raw(Duration::from_millis(800));
        let text = String::from_utf8_lossy(&data);
        match text.find("Smart") {
            Some(i) => text[i..].trim().to_string(),
            None => {
                let t = text.trim_matches(|c: char| c == '\0' || c == '\r' || c == '\n' || c == ' ');
                if t.is_empty() {
                    "unknown".to_string()
                } else {
                    t.to_string()
                }
            }
        }
    }

    pub fn query_resolution(&mut self) -> Option<(u32, u32)> {
        let _ = self.write_all(&protocol::packet(protocol::CMD_RESOLUTION, &[0x01]));
        let data = self.read_raw(Duration::from_millis(800));
        let needle = [0x01, 0x40, 0x01, 0x40]; // 0x0140 = 320 (big-endian in reply)
        if data.windows(4).any(|w| w == needle) {
            Some((SIZE, SIZE))
        } else {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore]
    fn real_device_smoke() {
        let port = find_port().expect("no AIO device attached");
        println!("found device at {port}");
        let mut dev = Device::open(&port).expect("open failed");
        dev.init(255).expect("init failed");
        println!("firmware: {:?}", dev.firmware);
        println!("resolution: {:?}", dev.resolution);
        dev.set_brightness(255).expect("brightness failed");
        println!("brightness set to 255");
    }
}
