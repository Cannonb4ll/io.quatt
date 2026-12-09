import {DeviceFlowArgs, QuattAllElectricDriver} from "../../lib/quatt/all-electric-driver";
import {PRESSURE_BELOW_MS, PressureSample, belowThresholdFor} from "../../lib/quatt/all-electric";

interface PressureArgs extends DeviceFlowArgs {
    pressure: number;
}

interface PressureState {
    history: PressureSample[];
}

class QuattHeatChargerDriver extends QuattAllElectricDriver {
    protected readonly deviceName = 'Quatt HeatCharger';

    async onInit(): Promise<void> {
        const {flow} = this.homey;

        flow.getDeviceTriggerCard('heatcharger_pressure_below')
            .registerRunListener(async (args: PressureArgs, state: PressureState) =>
                belowThresholdFor(state.history ?? [], Number(args.pressure), PRESSURE_BELOW_MS));

        flow.getConditionCard('heatcharger_pressure_compare')
            .registerRunListener(async (args: PressureArgs) => {
                const pressure: unknown = args.device.getCapabilityValue('measure_heatcharger_pressure');
                return typeof pressure === 'number' && pressure > args.pressure;
            });
    }
}

module.exports = QuattHeatChargerDriver;
