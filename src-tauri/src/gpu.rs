use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuDevice {
    id: String,
    name: String,
    vendor: String,
    bus: Option<String>,
    driver: Option<String>,
    utilization: Option<f64>,
    #[serde(rename = "memoryUsedMiB")]
    memory_used_mib: Option<f64>,
    #[serde(rename = "memoryTotalMiB")]
    memory_total_mib: Option<f64>,
    temperature_c: Option<f64>,
    power_w: Option<f64>,
    #[serde(rename = "clockMHz")]
    clock_mhz: Option<f64>,
    fan_percent: Option<f64>,
    details: Option<String>,
}

#[derive(Serialize)]
pub struct GpuSnapshot {
    devices: Vec<GpuDevice>,
    warning: Option<String>,
}

fn metric(value: &str, min: f64, max: f64) -> Option<f64> {
    let number: f64 = value.trim().parse().ok()?;
    (number.is_finite() && number >= min && number <= max).then_some(number)
}

pub fn parse_snapshot(output: &str, diagnostics: &str) -> Result<GpuSnapshot, String> {
    let mut lines = output.lines().skip_while(|line| *line != "gpu-snapshot-v1");
    if lines.next().is_none() {
        return Err("GPU collector did not start".into());
    }
    let mut devices = BTreeMap::<String, GpuDevice>::new();
    let mut has_dxg_proxy = false;
    loop {
        let header = lines.next().ok_or("Incomplete GPU snapshot")?;
        if header == "gpu-snapshot-end" {
            break;
        }
        if header == "dxg-proxy" {
            has_dxg_proxy = true;
            continue;
        }
        let id = header
            .strip_prefix("device\t")
            .filter(|id| !id.is_empty())
            .ok_or("Invalid GPU record")?;
        let device = devices.entry(id.to_owned()).or_insert_with(|| GpuDevice {
            id: id.to_owned(),
            name: id.to_owned(),
            vendor: "Unknown".into(),
            ..GpuDevice::default()
        });
        loop {
            let line = lines.next().ok_or("Incomplete GPU record")?;
            if line == "end" {
                break;
            }
            let (field, value) = line.split_once('\t').ok_or("Invalid GPU field")?;
            if field == "detail" {
                let report = device.details.get_or_insert_with(String::new);
                if !report.is_empty() {
                    report.push('\n');
                }
                report.push_str(value);
                continue;
            }
            if value.trim().is_empty() {
                continue;
            }
            match field {
                "name" => device.name = value.to_owned(),
                "vendor" => device.vendor = value.to_owned(),
                "bus" => device.bus = Some(value.to_owned()),
                "driver" => device.driver = Some(value.to_owned()),
                "utilization" => {
                    device.utilization = metric(value, 0.0, 100.0).or(device.utilization)
                }
                "memoryUsedMiB" => {
                    device.memory_used_mib = metric(value, 0.0, f64::MAX).or(device.memory_used_mib)
                }
                "memoryTotalMiB" => {
                    device.memory_total_mib =
                        metric(value, 0.0, f64::MAX).or(device.memory_total_mib)
                }
                "temperatureC" => {
                    device.temperature_c = metric(value, -273.15, f64::MAX).or(device.temperature_c)
                }
                "powerW" => device.power_w = metric(value, 0.0, f64::MAX).or(device.power_w),
                "clockMHz" => device.clock_mhz = metric(value, 0.0, f64::MAX).or(device.clock_mhz),
                "fanPercent" => {
                    device.fan_percent = metric(value, 0.0, 100.0).or(device.fan_percent)
                }
                _ => {}
            }
        }
    }
    let warning: String = diagnostics.trim().chars().take(1024).collect();
    if devices.is_empty() && !warning.is_empty() {
        return Err(warning);
    }
    if devices.is_empty() && has_dxg_proxy {
        return Err(
            "WSL exposes a GPU interface but no supported driver reports its hardware information"
                .into(),
        );
    }
    Ok(GpuSnapshot {
        devices: devices.into_values().collect(),
        warning: (!warning.is_empty()).then_some(warning),
    })
}
