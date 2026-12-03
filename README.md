# Quatt Homey App

Integrate your Quatt heat pump with Homey for monitoring, automation, and energy tracking. This app reads data from the Quatt Commander-In-Chief (CiC) and exposes it as Homey capabilities.

## Features

- **Real-time monitoring** of heat pump, boiler, and thermostat data
- **Homey Energy tab integration** - track power consumption (W) and energy usage (kWh)
- **Quatt Duo support** - works with single and dual heat pump setups
- **Quatt All-Electric support** - HeatBattery and HeatCharger as separate devices (local, no cloud needed)
- **Flow triggers & conditions** - automate based on heating status, temperatures, COP, and more
- **Remote control via Quatt Cloud** - control sound levels and pricing limits (requires pairing)
- **Automatic device discovery** - finds your Quatt CiC on the local network

## Energy Tracking

The app integrates with Homey's Energy tab, allowing you to:
- See real-time power consumption on the device tile
- Track cumulative energy usage (kWh) over time
- Monitor your heat pump's energy consumption alongside other devices

> **Note:** Energy data starts accumulating from when the device is added. The Quatt API provides real-time power readings; historical data is not available.

## Available Sensors

### Heat Pump
- Power consumption (W)
- Thermal power output
- COP (Coefficient of Performance)
- Working mode
- Outside temperature
- Incoming/outgoing water temperature
- Water temperature difference (computed)
- Silent mode status
- Limited by COP status

### Boiler
- Central heating mode
- Flame on/off
- Hot water active
- Incoming/outgoing water temperature
- Water pressure

### Thermostat
- Room temperature
- Room temperature setpoint
- Heating/cooling active
- Hot water demand
- Water supply temperature setpoint

### Flow Meter
- Water flow speed
- Water supply temperature

### All-Electric (HeatBattery and HeatCharger)

On a Quatt All-Electric system the CiC also reports the HeatBattery and the HeatCharger (indoor unit).
Add them as two extra devices next to the existing Quatt device (which keeps showing the outdoor unit(s)).
Both read the same local CiC feed; nothing is sent to the cloud.

**Quatt HeatBattery**
- Shower minutes left
- Temperature top, middle and bottom
- Mode of the All-Electric system (16 modes, e.g. idle, charging, charging with element, discharging, dynamic prices)
- Element power and Element total: the power and the energy (kWh) of the backup element for hot water (an estimate,
  see below)
- Anti-legionella
- For Flow and Insights only: charging, discharging, boost, element on/off and the mode as a number
- Settings: the size of the HeatBattery (M, L or XL), used for the heat estimate of a charge, and the power of the element

**Quatt HeatCharger**
- Power and Total: the power and the energy (kWh) of the compressor (reported by the CiC), plus the backup heater for
  central heating (an estimate) and an assumed standby power (see below)
- Heating water in, heating supply and pressure
- Backup heater for central heating on/off (derived from the mode)
- For Flow and Insights only: the power of the compressor and of the backup heater
- Settings: the power of the backup heater, the standby power and the end of a charge

**Where is which power consumption?** An All-Electric system has three consumers. Each one is counted at its own
device, so the Homey Energy tab adds them up without counting anything twice:

| Consumer | Device | Source |
| --- | --- | --- |
| Outdoor unit(s) | Quatt | reported by the CiC |
| Indoor unit: compressor | Quatt HeatCharger | reported by the CiC |
| Indoor unit: backup heater for central heating | Quatt HeatCharger | estimate: the configured power while the mode uses it |
| Indoor unit: standby | Quatt HeatCharger | assumption: 6 W, adjustable |
| Backup element for hot water | Quatt HeatBattery | estimate: the configured power while the mode uses it |

There is no single total for the indoor unit: the total is in the Energy tab, and per charge in the flow card
"Charge of the HeatBattery finished".

**Flow cards**
- When (HeatBattery): mode changed, shower minutes drop below a value, discharging started/stopped,
  anti-legionella started/stopped, element on/off, element on for a number of minutes
- When (HeatCharger): charge started (mode, shower minutes just before the charge), charge finished (duration,
  kWh of the compressor, of the element and of the two together, shower minutes at start and end, modes, estimated
  increase in stored heat),
  heating pressure below a value for a minute
- And: mode is ..., HeatBattery is charging, shower minutes above a value, element is on, pressure above a value
- Homey itself adds "becomes greater/less than" cards for every number value, such as the temperatures and the power

**Widget**: Quatt HeatBattery, with shower minutes, the three temperatures, the mode, the power of the element and
(with the HeatCharger) the power of the HeatCharger and the pressure.

> **Note on the elements:** an All-Electric system has two electric elements, and the CiC reports neither. The app
> counts the configured power for as long as the mode uses the element: the element for hot water in the HeatBattery in
> modes 3, 4 and 5 (counted at the Quatt HeatBattery), and the backup heater for central heating in modes 6, 7, 9 and 15
> (counted at the Quatt HeatCharger). The defaults are 1950 W for the element for hot water and 2000 W for the backup
> heater for central heating. Quatt lists 2 kW for that backup heater and no separate figure for the element in the
> HeatBattery. The 1950 W follows from the electricity figure in the Quatt app during one boost on a HeatBattery XL
> (1930 to 1950 W above the outdoor units and the compressor); a P1 meter measured about 1830 to 1910 W on that system.
> The backup heater for central heating has not been seen or measured on a real system yet. Measure your own with a
> P1 meter and adjust the settings if needed.
> The mode list follows the All-Electric modes of the Home Assistant integration; not every mode has been seen on a real system yet.
> A mode that the app does not know is shown as a number only.

> **Note on the standby power:** the CiC reports 0 W for the HeatCharger at rest, and Quatt publishes no standby figure.
> The app adds 6 W by default, the value that a Quatt outdoor unit reports at rest. This is an assumption, not a
> measurement: set your own measurement in the settings of the Quatt HeatCharger, or 0 to leave it out. The compressor
> energy in the flow card "Charge of the HeatBattery finished" does not include it.

> **Note on the energy meters:** "Element total" (Quatt HeatBattery) and "Total" (Quatt HeatCharger) are running totals
> in kWh since the device was added, not a value per day. The Energy tab of Homey shows the consumption per period.

> **Note on the heat estimate:** the flow card "Charge of the HeatBattery finished" reports the increase in stored heat:
> how much more heat the HeatBattery holds at the end of a charge than just before it. It is estimated from the three
> temperatures and the volume of the HeatBattery (M 147, L 187 or XL 282 liters). It is not the heat that the HeatCharger
> delivered: hot water that is used during the charge lowers it. So it can be lower than the electricity used, or
> negative. The CiC does not report the size, so choose it in the settings of the Quatt HeatBattery device. Until then
> the flow card reports 0 for the heat.

> **Note on a charge:** a charge starts at the first reading in which the HeatBattery is charging and is closed after
> 3 minutes without charging (adjustable in the settings of the Quatt HeatCharger). The shower minutes at the start are
> those of the reading just before the charge, in both flow cards. The shower minutes at the end and the heat are the
> highest reading from the last charging reading until the charge is closed. A charge is tracked in memory: when the app
> restarts during a charge, the card "charge started" starts a second time and the card "charge finished" covers only
> the part after the restart. The energy meters keep their value. The charge total in the card "charge finished" is
> the compressor plus the element as the card reports them; the standby power and the outdoor unit(s) are not in it.

> **Note on a boost:** a boost that you start in the Quatt app shows as the mode "Charge - boost", with the element for
> hot water on for the whole boost. The Quatt app counts down from 30 minutes and states that showering or filling a
> bath stops the boost. During the boost that was tested (on an All-Electric Duo), the outdoor units stopped heating
> until the boost was over.

> **Note on the Quatt app:** the electricity figure on the home screen of the Quatt app is the three consumers together.
> In Homey that is the sum of the power of the devices Quatt, Quatt HeatCharger and Quatt HeatBattery. Compared on an
> All-Electric Duo while the outdoor units were heating, while pumping around a charge and during a boost.

> **Note on the device tile:** Homey decides which value is on the tile of a device (the status indicator). For the
> Quatt HeatBattery that was the power of the element on the test system. To see the shower minutes on the tile, choose
> them as the status indicator in the settings of the device.

> **Note on Insights:** over a day or longer, Insights shows averages. For the mode as a number that gives values that
> are not the mode: a change from 14 to 0 can show as 8, the number of another mode. Zoom in to see the real values, or
> use the flow cards "mode changed" and "mode is".

When the CiC gets a new IP address, both devices find it again (through the other Quatt devices, or with a network scan).

## Installation

### Prerequisites

Install the [Homey CLI](https://apps.developer.homey.app/the-basics/getting-started):

```bash
npm install -g homey
homey login
```

### Install from Source

```bash
# Clone the repository
git clone https://github.com/WebBuildsNL/io.quatt.git
cd io.quatt

# Install dependencies
npm install

# Build and install on your Homey
homey app install
```

To update to a newer version, pull the latest changes and reinstall:

```bash
git pull
homey app install
```

### Uninstall

```bash
homey app uninstall
```

## Remote Control (Optional)

The app supports remote control of your Quatt via the Quatt Cloud Mobile API. This enables Flow action cards for:
- Setting day/night sound levels
- Setting pricing limits

To enable remote control:
1. Go to the device settings in Homey
2. Select "Repair Device"
3. Follow the pairing flow (requires pressing the CiC button)

## Configuration

### Device Settings

- **IP Address Override** - Manually set the Quatt CiC IP address if auto-discovery doesn't work
- **Update Interval** - How often to poll for data (1-60 seconds, default: 5)

## Community & Support

- [Dutch forum thread](https://community.homey.app/t/app-pro-quatt-nl/91802)
- [English forum thread](https://community.homey.app/t/app-pro-quatt/91446)

## Contributing

Contributions are welcome! Please open an issue or pull request on GitHub.

### Local Development

```bash
npm install      # Install dependencies
npm test         # Run tests
homey app run    # Run with live logs
```

## Credits

- Maintained by Dennis Smink ([@cannonb4ll](https://github.com/cannonb4ll))
- Original app by [@trietsch](https://github.com/trietsch)
- Additions by [@jvmenen](https://github.com/jvmenen)
- Additions by [@cannonb4ll](https://github.com/cannonb4ll)


## License

This project is licensed under the MIT License.
