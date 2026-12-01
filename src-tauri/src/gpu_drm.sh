gpu_read_field() {
    [ -f "$1" ] && [ -r "$1" ] || return 1
    IFS= read -r gpu_field 2>/dev/null < "$1" || [ -n "$gpu_field" ] || return 1
    printf '%s\n' "$gpu_field"
}

gpu_metric() {
    [ -r "$2" ] || return 0
    IFS= read -r gpu_raw 2>/dev/null < "$2" || [ -n "$gpu_raw" ] || return 0
    printf '%s\t%s\t%s\n' "$1" "$gpu_raw" "$3"
}

pci_root=/sys/bus/pci/devices
drm_root=/sys/class/drm
if [ ! -r "$pci_root" ] && [ ! -r "$drm_root" ]; then
    printf '%s\n' 'PCI and DRM inventory unavailable' >&2
fi

seen='|'
dxg_seen=0
gpu_count=0
for entry in "$pci_root"/* "$drm_root"/card[0-9]*; do
    [ -d "$entry" ] || continue
    bus=
    case "$entry" in
        "$pci_root"/*)
            IFS= read -r pci_class 2>/dev/null < "$entry/class" || continue
            case "$pci_class" in 0x03*) ;; *) continue ;; esac
            bus=${entry##*/}
            device=$entry
            id=$bus
            ;;
        *)
            card=${entry##*/}
            case "${card#card}" in *[!0-9]*) continue ;; esac
            device=$(readlink -f "$entry/device" 2>/dev/null) || continue
            [ -d "$device" ] || continue
            node=${device##*/}
            case "$node" in
                ????:??:??.?) bus=$node; id=$bus ;;
                *) id=$device ;;
            esac
            ;;
    esac
    vendor_id=$(gpu_read_field "$device/vendor")
    product_id=$(gpu_read_field "$device/device")
    driver=$(readlink "$device/driver" 2>/dev/null)
    driver=${driver##*/}
    case "${device##*/}:$driver" in vgem:*|vkms:*|*:vgem|*:vkms) continue ;; esac
    if [ "$vendor_id:$product_id" = 0x1414:0x008e ] && [ -c /dev/dxg ]; then
        dxg_seen=1
        continue
    fi
    case "$seen" in *"|$id|"*) continue ;; esac
    seen="$seen$id|"
    gpu_count=$((gpu_count + 1))
    if [ "$gpu_count" -gt 64 ]; then
        printf '%s\n' 'DRM/PCI device limit reached (64)' >&2
        break
    fi

    case "$vendor_id" in
        0x1002) vendor=AMD ;;
        0x8086) vendor=Intel ;;
        0x10de) vendor=NVIDIA ;;
        0x1af4) vendor=Virtio ;;
        0x15ad) vendor=VMware ;;
        0x102b) vendor=Matrox ;;
        0x1a03) vendor=ASPEED ;;
        0x1234) vendor=QEMU ;;
        *) vendor=$vendor_id ;;
    esac
    name=$(gpu_read_field "$device/product_name")
    pci_info=
    if [ "$include_details" = 1 ] && [ -n "$bus" ] && command -v lspci >/dev/null 2>&1; then
        pci_info=$(LC_ALL=C lspci -Dnnvvk -s "$bus" 2>/dev/null | head -c 16384)
        if [ -z "$name" ] && [ -n "$pci_info" ]; then
            name=$(printf '%s\n' "$pci_info" | sed -n '1{s/^.*\[[[:xdigit:]]\{4\}\]: //; s/ (rev .*//; s/ (prog-if .*//; p;}')
        fi
    fi
    if [ -z "$bus" ] && [ -r "$device/of_node/compatible" ]; then
        compatible=$(tr '\000' '\n' < "$device/of_node/compatible" | head -n 1)
        [ -n "$vendor" ] || vendor=${compatible%%,*}
        [ -n "$name" ] || name=$compatible
    fi
    if [ -z "$name" ]; then
        if [ -n "$product_id" ]; then
            name="${vendor:-PCI} [${vendor_id#0x}:${product_id#0x}]"
        else
            name=${driver:-${device##*/}}
        fi
    fi
    printf 'device\t%s\nname\t%s\n' "$id" "$name"
    [ -z "$vendor" ] || printf 'vendor\t%s\n' "$vendor"
    [ -z "$bus" ] || printf 'bus\t%s\n' "$bus"
    [ -z "$driver" ] || printf 'driver\t%s\n' "$driver"

    {
        gpu_metric utilization "$device/gpu_busy_percent" 1
        gpu_metric memoryUsedMiB "$device/mem_info_vram_used" 1048576
        gpu_metric memoryTotalMiB "$device/mem_info_vram_total" 1048576
        for clock in "$device"/tile*/gt*/freq0/act_freq "$device"/drm/card*/gt/gt*/rps_act_freq_mhz "$device"/drm/card*/gt_act_freq_mhz; do
            gpu_metric clockMHz "$clock" 1
        done
        for sensor in "$device"/hwmon/hwmon*; do
            [ -d "$sensor" ] || continue
            gpu_metric temperatureC "$sensor/temp1_input" 1000
            gpu_metric powerW "$sensor/power1_average" 1000000
            gpu_metric powerW "$sensor/power1_input" 1000000
            if [ "$driver" = amdgpu ]; then
                gpu_metric clockMHz "$sensor/freq1_input" 1000000
                gpu_metric fanPercent "$sensor/pwm1" 2.55
            fi
        done
        if [ -r "$device/pp_dpm_sclk" ]; then
            LC_ALL=C awk '/\*/ && tolower($2) ~ /^[0-9]+mhz$/ {
                printf "clockMHz\t%d\t1\n", $2 + 0
                exit
            }' "$device/pp_dpm_sclk" 2>/dev/null
        fi
    } | LC_ALL=C awk -F '\t' '$2 ~ /^-?[0-9]+$/ && !seen[$1] {
        value = $2 / $3
        if ($1 != "temperatureC" && value < 0) next
        if (($1 == "utilization" || $1 == "fanPercent") && value > 100.001) next
        printf "%s\t%.6f\n", $1, value
        seen[$1] = 1
    }'

    if [ "$include_details" = 1 ]; then
        if [ -n "$pci_info" ]; then
            printf '%s\n' "$pci_info" | awk '{printf "detail\t%s\n", $0}'
        fi
        for attr in vendor device class revision subsystem_vendor subsystem_device boot_vga numa_node irq current_link_speed current_link_width max_link_speed max_link_width driver/module/version vbios_version product_number serial_number unique_id mem_info_vram_total mem_info_vis_vram_total mem_info_gtt_total sriov_totalvfs sriov_numvfs; do
            value=$(gpu_read_field "$device/$attr") || continue
            printf 'detail\t%s: %s\n' "$attr" "$value"
        done
        for attr in "$device"/hwmon/hwmon*/fan1_input "$device"/hwmon/hwmon*/power1_cap "$device"/hwmon/hwmon*/temp[1-3]_crit "$device"/hwmon/hwmon*/freq2_input; do
            value=$(gpu_read_field "$attr") || continue
            printf 'detail\t%s: %s\n' "${attr#"$device"/}" "$value"
        done
        for attr in pp_dpm_sclk pp_dpm_mclk pp_dpm_pcie; do
            if [ -r "$device/$attr" ]; then
                head -c 2048 "$device/$attr" 2>/dev/null | awk -v key="$attr" '{printf "detail\t%s: %s\n", key, $0}'
            fi
        done
    fi
    printf 'end\n'
done
if [ "$dxg_seen" = 1 ]; then
    printf 'dxg-proxy\n'
fi
