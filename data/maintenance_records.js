/* 自动与 data/maintenance_records.json 同源的浏览器伴随数据；由 tools/investigate.js 重新生成，勿手改。 */
window.TIRE_LAB_MAINTENANCE_RECORDS = {
  "format": "tire-maintenance-log/1",
  "schemaNote": "维修交接记录是从维修工位交接单数字化的权威台账：每条记录写明交换的两个轮位、交接时各轮位挂载轮胎的 tireId 与 RFID、发生圈次（动作在该圈完成后生效）。轮胎标识以 RFID 为准，轮位只是当时挂载关系。",
  "scenarioId": "mixed",
  "scenarioName": "混合软硬胎试车组",
  "seed": 20261203,
  "records": [
    {
      "maintenanceId": "MIX-MNT-20261203-01",
      "kind": "swap-two-wheels",
      "title": "混合组第 4 圈后交换两轮：右前软胎 S2 ⇄ 左后硬胎 H1",
      "atLap": 4,
      "effectiveAfterLap": 4,
      "slots": [
        "FR",
        "RL"
      ],
      "beforeMount": {
        "FL": "T-S1",
        "FR": "T-S2",
        "RL": "T-H1",
        "RR": "T-H2"
      },
      "afterMount": {
        "FL": "T-S1",
        "FR": "T-H1",
        "RL": "T-S2",
        "RR": "T-H2"
      },
      "handoff": {
        "FR": {
          "incomingTireId": "T-H1",
          "rfid": "RFID-HARD-H1",
          "compound": "hard",
          "fromSlot": "RL",
          "baselineWearMm": 0.12,
          "handoverNote": "左后新硬胎 H1（基线 0.12mm）交接挂载到右前；RFID 已扫描核对。"
        },
        "RL": {
          "incomingTireId": "T-S2",
          "rfid": "RFID-SOFT-S2",
          "compound": "soft",
          "fromSlot": "FR",
          "baselineWearMm": 1.18,
          "handoverNote": "右前用过软胎 S2（基线 1.18mm，第 4 圈末约 1.80mm）交接挂载到左后；其历史磨损必须随胎走。"
        }
      },
      "reason": "追查演练操作：在混合软硬胎试车组上执行一次仅交换两轮（FR↔RL）的维修，用于复现『换胎/换位后旧磨损重新出现』并核对求值缓存键。",
      "technician": "solo-manager",
      "recordSource": "maintenance-handoff-sheet",
      "rfidVerified": true
    }
  ]
};
