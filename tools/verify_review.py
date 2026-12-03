#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
轮胎磨耗项目 —— 独立复核脚本（Python 实现，不调用任何 JS 模型代码）。

两项复核：
  1. 载入 data/practice_scenario.json（练习场景），用独立的载荷转移 + 积分方法
     从原始传感通道推导每只轮胎的负荷历史（里程 / 滑移功 / 预期磨损），
     再与场景里冻结的运行值（runtime.byTire）比较。
  2. 载入 samples/tire_wear_sample.json 与 samples/tire_wear_sample.csv，
     独立重算左右互换小样的肩磨耗增量，校验人工标注
     manual_annotation.label == wear_migrates_with_identity 及其证据数字。

退出码：全部通过 0，否则 1。
"""
import csv
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PRACTICE = ROOT / "data" / "practice_scenario.json"
SAMPLE_JSON = ROOT / "samples" / "tire_wear_sample.json"
SAMPLE_CSV = ROOT / "samples" / "tire_wear_sample.csv"

# ---- 独立抄录的物理常数（与 js/core.js 同一组标定，但这里是独立实现） ----
G = 9.81
MASS_KG = 1200.0
CG_H = 0.55
WHEELBASE = 2.6
TRACK = 1.6
FRONT_BIAS = 0.52
WORK_MU_COEF = 0.9
WEAR_K = 4.2e-8
SLOT_SIDE = {"FL": -1.0, "RL": -1.0, "FR": 1.0, "RR": 1.0}
SLOT_FRONT = {"FL": True, "FR": True, "RL": False, "RR": False}

TOL_KM = 0.005
TOL_WORK = 0.03
TOL_WEAR_ABS = 0.05
TOL_WEAR_REL = 0.10

failures = []
checks_run = 0


def check(cond, msg):
    global checks_run
    checks_run += 1
    print(("  [PASS] " if cond else "  [FAIL] ") + msg)
    if not cond:
        failures.append(msg)


def rel_diff(a, b):
    if b == 0:
        return 0.0 if a == 0 else 1.0
    return abs(a - b) / abs(b)


def independent_fz(slot, ax_g, ay_g):
    """静态轴荷 + 纵/横向载荷转移，独立推导单轮垂直载荷。"""
    ax = ax_g * G
    ay = ay_g * G
    share = FRONT_BIAS if SLOT_FRONT[slot] else 1 - FRONT_BIAS
    fz = MASS_KG * G * share / 2.0
    d_long = MASS_KG * ax * CG_H / WHEELBASE
    d_lat = MASS_KG * ay * CG_H / TRACK
    fz += -d_long / 2.0 if SLOT_FRONT[slot] else d_long / 2.0
    fz += SLOT_SIDE[slot] * d_lat / 2.0
    return max(300.0, min(12000.0, fz))


def wear_factor(temp_c):
    return max(0.7, min(2.0, 0.75 + 0.011 * (temp_c - 70.0)))


def verify_practice():
    print("\n=== 复核 1：练习场景负荷历史独立推导 vs 运行值 ===")
    if not PRACTICE.exists():
        check(False, f"缺少 {PRACTICE}，请先运行 node tools/generate_data.js")
        return
    sc = json.loads(PRACTICE.read_text(encoding="utf-8"))
    compounds = sc.get("compounds", {})
    meta = {m["id"]: m for m in sc.get("tireMeta", [])}

    derived = {}
    lap_work_temp = {}  # (tire, lap) -> work J
    for row in sc["telemetry"]:
        tid = row["tireId"]
        d = derived.setdefault(tid, {"km": 0.0, "work": 0.0})
        dt = float(row["dtS"])
        v_wheel = float(row["wheelSpeedKmh"]) / 3.6
        fz = independent_fz(row["slot"], float(row["axG"]), float(row["ayG"]))
        mu = WORK_MU_COEF * compounds[meta[tid]["compound"]]["gripBase"]
        d["km"] += v_wheel * dt / 1000.0
        work = mu * fz * float(row["slipSpeedMps"]) * dt
        d["work"] += work
        key = (tid, int(row["lap"]))
        lap_work_temp.setdefault(key, 0.0)
        lap_work_temp[key] += work

    temp_by_lap = {}
    for rec in sc.get("lapRecords", []):
        temp_by_lap[(rec["tireId"], int(rec["lap"]))] = float(rec["tempC"])

    runtime = {r["tireId"]: r for r in sc["runtime"]["byTire"]}
    print(f"  场景: {sc['scenarioName']} | 原始通道行: {len(sc['telemetry'])} | 轮胎: {len(derived)}")
    print(f"  {'轮胎':<7}{'里程推导/运行(km)':>22}{'偏差%':>8}{'滑移功推导/运行(kJ)':>26}{'偏差%':>8}{'磨损预期/运行(mm)':>24}")

    for tid in sorted(derived):
        d = derived[tid]
        rt = runtime[tid]
        km_diff = rel_diff(d["km"], rt["sessionKm"])
        work_diff = rel_diff(d["work"], rt["sessionSlipWorkJ"])

        expected_delta = 0.0
        for (t, lap), w in sorted(lap_work_temp.items()):
            if t != tid:
                continue
            comp = compounds[meta[tid]["compound"]]
            expected_delta += WEAR_K * w * comp["wearRate"] * wear_factor(temp_by_lap[(tid, lap)])
        expected_wear = meta[tid]["initialWearMm"] + expected_delta
        run_wear = rt["finalWearMm"]
        wear_abs = abs(expected_wear - run_wear)
        wear_rel = rel_diff(expected_wear, run_wear)

        ok_km = km_diff <= TOL_KM
        ok_work = work_diff <= TOL_WORK
        ok_wear = wear_abs <= TOL_WEAR_ABS or wear_rel <= TOL_WEAR_REL
        check(ok_km, f"{tid} 里程 {d['km']:.3f} vs 运行 {rt['sessionKm']:.3f} km（相对偏差 {km_diff*100:.3f}% ≤ {TOL_KM*100:.1f}%）")
        check(ok_work, f"{tid} 滑移功 {d['work']/1000:.1f} vs 运行 {rt['sessionSlipWorkJ']/1000:.1f} kJ（相对偏差 {work_diff*100:.3f}% ≤ {TOL_WORK*100:.0f}%）")
        check(ok_wear, f"{tid} 预期磨损 {expected_wear:.3f} vs 运行 {run_wear:.3f} mm（绝对差 {wear_abs:.4f}，相对 {wear_rel*100:.2f}%）")
        print(f"  {tid:<7}{d['km']:>10.3f}/{rt['sessionKm']:<10.3f}{km_diff*100:>7.3f}%"
              f"{d['work']/1000:>13.1f}/{rt['sessionSlipWorkJ']/1000:<11.1f}{work_diff*100:>7.3f}%"
              f"{expected_wear:>11.3f}/{run_wear:<11.3f}")


def verify_sample():
    print("\n=== 复核 2：人工标注小样（左右互换不对称磨耗）===")
    if not SAMPLE_JSON.exists():
        check(False, f"缺少 {SAMPLE_JSON}，请先运行 node tools/generate_data.js")
        return
    sample = json.loads(SAMPLE_JSON.read_text(encoding="utf-8"))
    ann = sample.get("manual_annotation")
    check(isinstance(ann, dict), "小样已包含 manual_annotation 人工标注块")
    if not isinstance(ann, dict):
        return
    check(ann.get("label") == "wear_migrates_with_identity",
          f"人工标签 = {ann.get('label')}（预期 wear_migrates_with_identity / 磨损随轮胎身份迁移）")

    per_lap = sample["perLap"]
    last_shoulders = {}
    for r in per_lap:
        last_shoulders[r["tireId"]] = (float(r["shoulderAmm"]), float(r["shoulderBmm"]), int(r["lap"]))

    # CSV 与 JSON 一致性
    check(SAMPLE_CSV.exists(), "samples/tire_wear_sample.csv 存在")
    if SAMPLE_CSV.exists():
        with SAMPLE_CSV.open(encoding="utf-8") as f:
            csv_rows = list(csv.DictReader(f))
        check(len(csv_rows) == len(per_lap) == 24, f"CSV {len(csv_rows)} 行 == JSON perLap {len(per_lap)} 行（预期 4 胎 × 6 圈 = 24）")
        csv_last = {}
        for row in csv_rows:
            csv_last[row["tire_id"]] = row
        for tid, (a, b, lap) in last_shoulders.items():
            crow = csv_last.get(tid)
            if crow:
                check(abs(float(crow["shoulder_a_mm"]) - a) < 1e-6 and abs(float(crow["shoulder_b_mm"]) - b) < 1e-6,
                      f"CSV 末圈肩磨耗与 JSON 一致：{tid} A={a} B={b}")

    evidence_by_id = {e["tireId"]: e for e in ann.get("evidence", []) if "tireId" in e}
    for tire in sample["tires"]:
        tid = tire["tireId"]
        init_a = float(tire["initial"]["shoulders"]["A"])
        init_b = float(tire["initial"]["shoulders"]["B"])
        last_a, last_b, last_lap = last_shoulders[tid]
        d_a = last_a - init_a
        d_b = last_b - init_b
        heavy_key = tire.get("heavyShoulder", "A")
        d_heavy = d_a if heavy_key == "A" else d_b
        d_light = d_b if heavy_key == "A" else d_a
        asym_bias = float(tire.get("asymBias", 1))

        ev = evidence_by_id.get(tid)
        if ev and "heavyDeltaMm" in ev:
            check(abs(float(ev["heavyDeltaMm"]) - d_heavy) <= 0.02,
                  f"标注证据 {tid} 重肩增量 {ev['heavyDeltaMm']}mm 与独立复算 {d_heavy:.4f}mm 一致（末圈 lap={last_lap}）")
            if "lightDeltaMm" in ev:
                check(abs(float(ev["lightDeltaMm"]) - d_light) <= 0.02,
                      f"标注证据 {tid} 轻肩增量 {ev['lightDeltaMm']}mm 与独立复算 {d_light:.4f}mm 一致")

        if asym_bias > 1.5:
            bound = d_heavy > 1.2 * d_light
            check(bound, f"不对称胎 {tid} 互换后重肩({heavy_key})增量 {d_heavy:.4f} > 轻肩增量 {d_light:.4f}×1.2 —— 偏磨随轮胎身份迁移")
            check(tire["initial"]["slot"] != tire["final"]["slot"],
                  f"{tid} 确实发生了左右/轮位互换：{tire['initial']['slot']} → {tire['final']['slot']}")
        else:
            check(abs(d_heavy - d_light) < 0.02, f"对照胎 {tid} 两肩等增：{d_heavy:.4f} vs {d_light:.4f}")

    check(sample["identityResult"]["identityMigration"] is True,
          "运行结果 identityResult.identityMigration = true")
    check(ann.get("finalVerdict", "").find("wear_migrates_with_identity") >= 0,
          "标注结论与预期结果一致：磨损随轮胎身份迁移")


def main():
    print("轮胎磨耗项目 · Python 独立复核（不依赖 JS 运行时）")
    verify_practice()
    verify_sample()
    print(f"\n=== 复核完成：{checks_run} 项检查，{len(failures)} 项失败 ===")
    if failures:
        print("失败项：")
        for m in failures:
            print("  - " + m)
        sys.exit(1)
    print("全部通过：独立推导的负荷历史与运行磨耗一致；人工标注小样经数据复算成立。")
    sys.exit(0)


if __name__ == "__main__":
    main()
