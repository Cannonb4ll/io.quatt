import {DeviceFlowArgs, DropState, QuattAllElectricDriver, droppedBelow} from "../../lib/quatt/all-electric-driver";

interface StartStopArgs extends DeviceFlowArgs {
    state: 'started' | 'stopped';
}

interface MinutesArgs extends DeviceFlowArgs {
    minutes: number;
}

interface ModeArgs extends DeviceFlowArgs {
    mode: string;
}

interface OnOffArgs extends DeviceFlowArgs {
    state: 'on' | 'off';
}

interface ActiveState {
    active: boolean;
}

const startedOrStopped = async (args: StartStopArgs, state: ActiveState): Promise<boolean> =>
    args.state === (state.active ? 'started' : 'stopped');

class QuattHeatBatteryDriver extends QuattAllElectricDriver {
    protected readonly deviceName = 'Quatt HeatBattery';

    async onInit(): Promise<void> {
        const {flow} = this.homey;

        flow.getDeviceTriggerCard('heatbattery_shower_minutes_below')
            .registerRunListener(async (args: MinutesArgs, state: DropState) => droppedBelow(state, args.minutes));

        flow.getDeviceTriggerCard('heatbattery_antilegionella_changed').registerRunListener(startedOrStopped);
        flow.getDeviceTriggerCard('heatbattery_discharging_changed').registerRunListener(startedOrStopped);

        flow.getDeviceTriggerCard('heatbattery_element_changed')
            .registerRunListener(async (args: OnOffArgs, state: { on: boolean }) =>
                args.state === (state.on ? 'on' : 'off'));

        flow.getDeviceTriggerCard('heatbattery_element_on_for')
            .registerRunListener(async (args: MinutesArgs, state: { minutes: number }) =>
                Number(args.minutes) === state.minutes);

        flow.getConditionCard('heatbattery_element_is_on')
            .registerRunListener(async (args: DeviceFlowArgs) =>
                args.device.getCapabilityValue('measure_heatbattery_element') === true);

        flow.getConditionCard('heatbattery_mode_is')
            .registerRunListener(async (args: ModeArgs) =>
                String(args.device.getCapabilityValue('alle_mode_number')) === String(args.mode));

        flow.getConditionCard('heatbattery_is_charging')
            .registerRunListener(async (args: DeviceFlowArgs) =>
                args.device.getCapabilityValue('measure_heatbattery_charging') === true);

        flow.getConditionCard('heatbattery_shower_minutes_compare')
            .registerRunListener(async (args: MinutesArgs) => {
                const minutes: unknown = args.device.getCapabilityValue('measure_heatbattery_shower_minutes');
                return typeof minutes === 'number' && minutes > args.minutes;
            });
    }
}

module.exports = QuattHeatBatteryDriver;
