if ! command -v nvidia-smi >/dev/null 2>&1 && [ -x /usr/lib/wsl/lib/nvidia-smi ]; then
    PATH=${PATH:+$PATH:}/usr/lib/wsl/lib
    export PATH
fi
if command -v nvidia-smi >/dev/null 2>&1; then
    (
        nv_fields=pci.bus_id,uuid,name,driver_version
        nv_metrics=utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,clocks.current.graphics,fan.speed
        nv_metric_count=7
        if ! nv_rows=$(nvidia-smi --query-gpu="$nv_fields,$nv_metrics" --format=csv,noheader,nounits 2>&1); then
            case $nv_rows in
                *"No devices were found"*) exit 0 ;;
                *"not a valid field"*|*"Unknown field"*|*"Invalid field"*)
                    nv_metric_count=4
                    if ! nv_rows=$(nvidia-smi --query-gpu="$nv_fields,utilization.gpu,memory.used,memory.total,temperature.gpu" --format=csv,noheader,nounits 2>&1); then
                        nv_metric_count=0
                        if ! nv_rows=$(nvidia-smi --query-gpu="$nv_fields" --format=csv,noheader,nounits 2>&1); then
                            printf '%s\n' 'NVIDIA device query failed' >&2
                            exit 0
                        fi
                    fi
                    printf '%s\n' 'NVIDIA driver does not support the requested telemetry fields' >&2
                    ;;
                *) printf '%s\n' 'NVIDIA device query failed' >&2; exit 0 ;;
            esac
        fi
        nv_tab=$(printf '\t')
        printf '%s\n' "$nv_rows" | awk -F ',[[:blank:]]*' -v metrics="$nv_metric_count" '
            BEGIN {
                split("utilization memoryUsedMiB memoryTotalMiB temperatureC powerW clockMHz fanPercent", keys, " ")
            }
            { sub(/\r$/, "") }
            /^[[:space:]]*$/ || /^No devices were found/ { next }
            {
                last_name = NF - metrics - 1
                if (last_name < 3) { invalid = 1; next }
                bus = tolower($1)
                if (bus !~ /^[0-9a-f]+:[0-9a-f][0-9a-f]:[0-9a-f][0-9a-f]\.[0-7]$/) bus = ""
                else {
                    split(bus, pci, ":")
                    while (length(pci[1]) > 4 && substr(pci[1], 1, 1) == "0") pci[1] = substr(pci[1], 2)
                    bus = pci[1] ":" pci[2] ":" pci[3]
                }
                uuid = $2 ~ /^GPU-[[:alnum:]-]+$/ ? $2 : ""
                if (!length(bus) && !length(uuid)) { invalid = 1; next }
                name = $0
                sub(/^[^,]*,[[:blank:]]*[^,]*,[[:blank:]]*/, "", name)
                for (i = 0; i <= metrics; i++) sub(/,[^,]*$/, "", name)
                if (name ~ /^".*"$/) { name = substr(name, 2, length(name)-2); gsub(/""/, "\"", name) }
                gsub(/[[:cntrl:]]/, " ", name)
                driver = $(last_name+1)
                printf "device\t%s\nvendor\tNVIDIA\n", (length(bus) ? bus : uuid)
                if (length(bus)) printf "bus\t%s\n", bus
                if (length(uuid)) printf "uuid\t%s\n", uuid
                if (length(name) && name !~ /^\[?N\/A\]?$/) printf "name\t%s\n", name
                if (driver ~ /^[[:alnum:]._-]+$/) printf "driver\t%s\n", driver
                for (i = 1; i <= metrics; i++) {
                    value = $(last_name+1+i)
                    if (value ~ /^-?[0-9]+([.][0-9]+)?$/) printf "%s\t%s\n", keys[i], value
                }
                print "end"
            }
            END { if (invalid) print "Unrecognized NVIDIA device record" > "/dev/stderr" }
        ' | while IFS= read -r nv_line; do
            case $nv_line in
                "device$nv_tab"*|"uuid$nv_tab"*) nv_selector=${nv_line#*"$nv_tab"} ;;
                end)
                    if [ "$include_details" = 1 ]; then
                        nvidia-smi -q -i "$nv_selector" 2>/dev/null | awk '
                            /NVSMI LOG/ { report = 1 }
                            /^    [^ ]/ { processes = ($0 ~ /^    Processes([[:space:]]|$)/) }
                            report && !processes {
                                sub(/\r$/, "")
                                if (!truncated && size + length($0) < 65536) {
                                    printf "detail\t%s\n", $0
                                    size += length($0) + 1
                                } else if (!truncated) { print "detail\t..."; truncated = 1 }
                            }
                            END { if (!report) print "NVIDIA hardware report unavailable" > "/dev/stderr" }
                        '
                    fi
                    ;;
            esac
            printf '%s\n' "$nv_line"
        done
    )
fi
