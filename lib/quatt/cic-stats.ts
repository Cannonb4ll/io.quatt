// Could use https://github.com/typestack/class-validator to validate the data

export interface CicTime {
    ts: bigint;
    tsHuman: string;
}

export interface CicHeatpump {
    modbusSlaveId: number;
    getMainWorkingMode: string; // string on purpose, as this makes conditions easier
    temperatureOutside: number;
    temperatureWaterIn: number;
    temperatureWaterOut: number;
    silentModeStatus: boolean;
    limitedByCop: boolean;
    powerInput: number;
    power: number
}

export interface CicBoiler {
    otFbChModeActive: boolean | null;
    otFbDhwActive: boolean | null;
    otFbFlameOn: boolean | null;
    otFbSupplyInletTemperature: number | null;
    otFbSupplyOutletTemperature: number | null;
    otTbCH: boolean;
    oTtbTurnOnOffBoilerOn: boolean;
    otFbWaterPressure: number | null;
}

export interface CicFlowMeter {
    waterSupplyTemperature: number;
}

export interface CicThermostat {
    otFtChEnabled: boolean;
    otFtDhwEnabled: boolean;
    otFtCoolingEnabled: boolean;
    otFtControlSetpoint: number;
    otFtRoomSetpoint: number;
    otFtRoomTemperature: number;
}

export interface CicQualityControl {
    flowRateFiltered: number;
    supervisoryControlMode: string; // string on purpose, as this makes conditions easier
    stickyPumpProtectionEnabled: boolean;
}

export interface CicSystem {
    hostName: string;
}

/**
 * HeatBattery of a Quatt All-Electric system (local CiC feed, key "hb").
 * Only present on All-Electric installations.
 */
export interface CicHeatBattery {
    topTemperature: number | null;
    middleTemperature: number | null;
    bottomTemperature: number | null;
    showerMinutes: number | null;
}

/**
 * HeatCharger (indoor unit) of a Quatt All-Electric system (local CiC feed, key "hc").
 * electricalPower is the compressor only; the backup element is not included.
 */
export interface CicHeatCharger {
    electricalPower: number | null;
    chHeatExchangerInletTemperature: number | null;
    distributionSystemSupplyTemperature: number | null;
    heatingSystemPressure: number | null;
}

/**
 * Supervisory control of a Quatt All-Electric system (local CiC feed, key "qcAllE").
 */
export interface CicAllElectric {
    allESupervisoryControlMode: number | null;
    isAntilegionellaActive: boolean | null;
}

export interface CicStats {
    time: CicTime;
    hp1: CicHeatpump;
    hp2?: CicHeatpump;
    boiler: CicBoiler;
    flowMeter: CicFlowMeter;
    thermostat: CicThermostat;
    qc: CicQualityControl;
    system: CicSystem;
    // All-Electric only, null or absent on other systems
    hb?: CicHeatBattery | null;
    hc?: CicHeatCharger | null;
    qcAllE?: CicAllElectric | null;
}
