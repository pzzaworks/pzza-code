// Temperatures of this Mac for the Devices menu and hub. The device agent
// reads Linux hwmon only, so on macOS the app fills "This Device" from here:
// Apple Silicon publishes its thermal sensors through the IOKit HID event
// system, which any process may read without root.

use serde::Serialize;

/// One grouped reading, the shape of `DeviceTemperature` in deviceHubTypes.ts.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Temperature {
    pub label: String,
    pub celsius: f64,
    pub high: Option<f64>,
}

/// Readings outside this range are idle or broken sensors, not temperatures.
#[cfg(any(target_os = "macos", test))]
const PLAUSIBLE: std::ops::RangeInclusive<f64> = 5.0..=130.0;

/// Apple Silicon starts throttling hard around here; the menu's Temp meter
/// fills toward it and warns 10 °C before.
#[cfg(any(target_os = "macos", test))]
const CPU_HIGH: f64 = 105.0;

#[cfg(any(target_os = "macos", test))]
const MAX_ENTRIES: usize = 8;

/// The groups shown, in display order (CPU first).
#[cfg(any(target_os = "macos", test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Group {
    Cpu,
    Gpu,
    Soc,
    Ssd,
    Battery,
}

#[cfg(any(target_os = "macos", test))]
impl Group {
    fn of(name: &str) -> Option<Self> {
        let name = name.to_ascii_lowercase();
        // Calibration constants and per-device probes are not temperatures
        // anyone wants to watch.
        if name.contains("tcal") {
            return None;
        }
        if name.contains("tdie") || name.starts_with("pacc") || name.starts_with("eacc") || name.contains("cpu") {
            Some(Self::Cpu)
        } else if name.contains("gpu") {
            Some(Self::Gpu)
        } else if name.starts_with("soc") {
            Some(Self::Soc)
        } else if name.contains("nand") || name.contains("ssd") {
            Some(Self::Ssd)
        } else if name.contains("battery") || name.contains("gas gauge") {
            Some(Self::Battery)
        } else {
            None
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Cpu => "CPU",
            Self::Gpu => "GPU",
            Self::Soc => "SoC",
            Self::Ssd => "SSD",
            Self::Battery => "Battery",
        }
    }

    fn high(self) -> Option<f64> {
        (self == Self::Cpu).then_some(CPU_HIGH)
    }
}

/// Groups raw (sensor name, °C) readings into one entry per kind, each the
/// hottest of its sensors, CPU first. Unknown and implausible sensors are
/// dropped.
#[cfg(any(target_os = "macos", test))]
fn group(readings: &[(String, f64)]) -> Vec<Temperature> {
    let mut hottest = std::collections::BTreeMap::<Group, f64>::new();
    for (name, celsius) in readings {
        if !celsius.is_finite() || !PLAUSIBLE.contains(celsius) {
            continue;
        }
        let Some(kind) = Group::of(name) else { continue };
        let entry = hottest.entry(kind).or_insert(*celsius);
        *entry = entry.max(*celsius);
    }
    hottest
        .into_iter()
        .take(MAX_ENTRIES)
        .map(|(kind, celsius)| Temperature {
            label: kind.label().into(),
            celsius: (celsius * 10.0).round() / 10.0,
            high: kind.high(),
        })
        .collect()
}

/// This Mac's grouped temperatures; empty on other systems or when the
/// sensors cannot be read.
#[tauri::command]
pub async fn mac_temperatures() -> Result<Vec<Temperature>, String> {
    tauri::async_runtime::spawn_blocking(read)
        .await
        .map_err(|error| format!("Reading temperatures failed: {error}"))
}

#[cfg(target_os = "macos")]
fn read() -> Vec<Temperature> {
    group(&hid::sensors())
}

#[cfg(not(target_os = "macos"))]
fn read() -> Vec<Temperature> {
    Vec::new()
}

#[cfg(target_os = "macos")]
mod hid {
    use objc2_core_foundation::{CFArray, CFDictionary, CFNumber, CFRetained, CFString, CFType};
    use std::ptr::NonNull;
    use std::sync::Mutex;

    // Vendor usage page and usage Apple's thermal sensors register under.
    const PAGE_APPLE_VENDOR: i32 = 0xff00;
    const USAGE_TEMPERATURE_SENSOR: i32 = 5;
    // kIOHIDEventTypeTemperature; its value is field 0 of that event type.
    const EVENT_TYPE_TEMPERATURE: i64 = 15;
    const FIELD_TEMPERATURE_LEVEL: u32 = (EVENT_TYPE_TEMPERATURE as u32) << 16;

    // Private but exported IOKit API (IOHIDEventSystemClient.h,
    // IOHIDServiceClient.h, IOHIDEvent.h). Every Create/Copy result is owned
    // (+1) and released through CFRetained.
    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOHIDEventSystemClientCreate(allocator: *const CFType) -> Option<NonNull<CFType>>;
        fn IOHIDEventSystemClientSetMatching(client: &CFType, matching: &CFDictionary) -> i32;
        fn IOHIDEventSystemClientCopyServices(client: &CFType) -> Option<NonNull<CFArray>>;
        fn IOHIDServiceClientCopyProperty(service: &CFType, key: &CFString) -> Option<NonNull<CFType>>;
        fn IOHIDServiceClientCopyEvent(service: &CFType, kind: i64, options: i32, timestamp: i64) -> Option<NonNull<CFType>>;
        fn IOHIDEventGetFloatValue(event: &CFType, field: u32) -> f64;
    }

    /// The matched client, created once. Its services are copied on every
    /// read so sensors that come and go are seen.
    struct Client(CFRetained<CFType>);

    // SAFETY: the client is never scheduled on a run loop or dispatch queue,
    // so it has no thread affinity, and the mutex below serializes every use.
    unsafe impl Send for Client {}

    static CLIENT: Mutex<Option<Client>> = Mutex::new(None);

    fn create() -> Option<Client> {
        // SAFETY: a null allocator means the default one; the result is owned.
        let client = unsafe { CFRetained::from_raw(IOHIDEventSystemClientCreate(std::ptr::null())?) };
        let keys = [CFString::from_static_str("PrimaryUsagePage"), CFString::from_static_str("PrimaryUsage")];
        let values = [CFNumber::new_i32(PAGE_APPLE_VENDOR), CFNumber::new_i32(USAGE_TEMPERATURE_SENSOR)];
        let matching = CFDictionary::<CFString, CFNumber>::from_slices(&[&keys[0], &keys[1]], &[&values[0], &values[1]]);
        // SAFETY: both are live CF objects; the dictionary is copied by the client.
        unsafe { IOHIDEventSystemClientSetMatching(&client, matching.as_opaque()) };
        Some(Client(client))
    }

    /// Every thermal sensor as (product name, °C), in the system's order.
    pub fn sensors() -> Vec<(String, f64)> {
        let mut cached = CLIENT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if cached.is_none() {
            *cached = create();
        }
        let Some(Client(client)) = cached.as_ref() else { return Vec::new() };
        let product = CFString::from_static_str("Product");
        // SAFETY: the client is live; the copied array is owned, and its
        // services are borrowed from it for the loop.
        let Some(services) = (unsafe { IOHIDEventSystemClientCopyServices(client) }) else { return Vec::new() };
        let services = unsafe { CFRetained::from_raw(services) };
        let mut readings = Vec::with_capacity(services.count() as usize);
        for index in 0..services.count() {
            // SAFETY: index is within the array; entries are IOHIDServiceClients.
            let service = unsafe { services.value_at_index(index) }.cast::<CFType>();
            if service.is_null() {
                continue;
            }
            // SAFETY: non-null entries are live while `services` is.
            let service = unsafe { &*service };
            // SAFETY: Copy results are owned and released on drop.
            let Some(name) = (unsafe { IOHIDServiceClientCopyProperty(service, &product) }) else { continue };
            let name = unsafe { CFRetained::from_raw(name) };
            let Some(name) = name.downcast_ref::<CFString>().map(ToString::to_string) else { continue };
            let Some(event) = (unsafe { IOHIDServiceClientCopyEvent(service, EVENT_TYPE_TEMPERATURE, 0, 0) }) else { continue };
            let event = unsafe { CFRetained::from_raw(event) };
            // SAFETY: `event` is a live temperature event.
            let celsius = unsafe { IOHIDEventGetFloatValue(&event, FIELD_TEMPERATURE_LEVEL) };
            readings.push((name, celsius));
        }
        readings
    }

    #[cfg(test)]
    mod tests {
        // Reads the real sensors: `cargo test mac_sensors -- --ignored --nocapture`.
        #[test]
        #[ignore]
        fn prints_real_sensors() {
            let started = std::time::Instant::now();
            let raw = super::sensors();
            let first = started.elapsed();
            let again = std::time::Instant::now();
            let _ = super::sensors();
            println!("first read {first:?}, cached read {:?}", again.elapsed());
            for (name, celsius) in &raw {
                println!("{name:40} {celsius:.1}");
            }
            println!("grouped: {:?}", super::super::group(&raw));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reading(name: &str, celsius: f64) -> (String, f64) {
        (name.into(), celsius)
    }

    #[test]
    fn groups_hottest_per_kind_cpu_first() {
        let grouped = group(&[
            reading("gas gauge battery", 31.04),
            reading("NAND CH0 temp", 38.0),
            reading("PMU tdie1", 52.3),
            reading("PMU tdie7", 61.87),
            reading("PMU2 tdie3", 58.0),
            reading("GPU MTR Temp Sensor1", 47.0),
            reading("SOC MTR Temp Sensor0", 49.5),
            reading("pACC MTR Temp Sensor2", 64.0),
        ]);
        let labels: Vec<&str> = grouped.iter().map(|entry| entry.label.as_str()).collect();
        assert_eq!(labels, ["CPU", "GPU", "SoC", "SSD", "Battery"]);
        assert_eq!(grouped[0], Temperature { label: "CPU".into(), celsius: 64.0, high: Some(CPU_HIGH) });
        assert_eq!(grouped[4].celsius, 31.0);
        assert!(grouped[1..].iter().all(|entry| entry.high.is_none()));
    }

    #[test]
    fn drops_implausible_and_unknown_sensors() {
        let grouped = group(&[
            reading("PMU tdie1", -100.0),
            reading("PMU tdie2", 0.0),
            reading("PMU tdie3", 400.0),
            reading("PMU tdie4", f64::NAN),
            reading("PMU tcal", 51.0),
            reading("PMU tdev1", 40.0),
            reading("NAND CH0 temp", 37.26),
        ]);
        assert_eq!(grouped, [Temperature { label: "SSD".into(), celsius: 37.3, high: None }]);
    }

    #[test]
    fn empty_without_sensors() {
        assert!(group(&[]).is_empty());
    }
}
