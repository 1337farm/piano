#![no_std]
// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.




use core::f32::consts::PI;
use core::panic::PanicInfo;


#[panic_handler]
fn panic(_info: &PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}


const FFT_SIZE: usize = 32768;
const HALF_FFT: usize = FFT_SIZE / 2;
const Q4: usize = HALF_FFT >> 2;
const QUARTER_FFT: usize = HALF_FFT >> 1;
const RING_SIZE: usize = 65536;
const MAX_HARMONICS: usize = 12;
const CANARY_MAGIC: u32 = 0xDEAD_BEEF;


// Quarantined, 64-byte aligned shared DSP memory layout (all zero-init in BSS so .wasm stays <20KB).
#[repr(C, align(64))]
struct EngineMemory {
    fft_mag: [f32; HALF_FFT],
    noise_floor: [f32; HALF_FFT],
    // stats layout (16 x 4 bytes):
    // [0] pitch, [1] cents, [2] confidence, [3] midi (i32 bits)
    // [4] snr, [5] b_val, [6] startup_frames (i32 bits), [7] status (i32 bits)
    // [8] pll_re, [9] pll_im, [10] target_freq, [11] unison_width
    stats: [f32; 16],
    harmonics: [f32; MAX_HARMONICS * 4],
    stretch: [f32; 128],
    fft_re: [f32; HALF_FFT],
    fft_im: [f32; HALF_FFT],
    bitrev: [u16; Q4],
    cos_tbl: [f32; QUARTER_FFT + 1],
    b_curve: [f32; 128],
    temperament: [f32; 12],
    ring_buf: [f32; RING_SIZE],
    canary_pre: u32,
    health_in: f32,
    health_out: f32,
    canary_post: u32,
}


static mut MEM: EngineMemory = EngineMemory {
    fft_mag: [0.0; HALF_FFT],
    noise_floor: [0.0; HALF_FFT],
    stats: [0.0; 16],
    harmonics: [0.0; MAX_HARMONICS * 4],
    stretch: [0.0; 128],
    fft_re: [0.0; HALF_FFT],
    fft_im: [0.0; HALF_FFT],
    bitrev: [0; Q4],
    cos_tbl: [0.0; QUARTER_FFT + 1],
    b_curve: [0.0; 128],
    temperament: [0.0; 12],
    ring_buf: [0.0; RING_SIZE],
    canary_pre: 0,
    health_in: 0.0,
    health_out: 0.0,
    canary_post: 0,
};


struct EngineConfig {
    sample_rate: f32,
    ref_pitch: f32,
    prominence_db: f32,
    clarity_thresh: f32,
    sub_tol_db: f32,
    bass_snr_db: f32,
    grace_frames: i32,
    trans_thresh_db: f32,
    treble_comp: f32,
    env_reset_sec: f32,
    noise_att: f32,
    noise_rel: f32,
    noise_hold: f32,
    gate_att: f32,
    gate_rel: f32,
    pure12: i32,
    stretch_mult: f32,
    startup_frames: i32,
    lock_frames: i32,
    last_midi: i32,
    pll_phase: f32,
    onset_age: i32,
    active_len: usize,
    hop_samples: i32,
    locked_midi: i32,
    locked_range_cents: f32,
    freeze_enabled: bool,
    float_cents: f32,
    initialized: bool,
}


static mut CFG: EngineConfig = EngineConfig {
    sample_rate: 44100.0,
    ref_pitch: 440.0,
    prominence_db: 12.0,
    clarity_thresh: 0.85,
    sub_tol_db: 25.0,
    bass_snr_db: 10.0,
    grace_frames: 30,
    trans_thresh_db: 15.0,
    treble_comp: 0.25,
    env_reset_sec: 6.0,
    noise_att: 0.001,
    noise_rel: 0.02,
    noise_hold: 0.0005,
    gate_att: 0.02,
    gate_rel: 0.15,
    pure12: 0,
    stretch_mult: 1.0,
    startup_frames: 0,
    lock_frames: 0,
    last_midi: -1,
    pll_phase: 0.0,
    onset_age: 999,
    active_len: FFT_SIZE,
    hop_samples: 256,
    locked_midi: 0,
    locked_range_cents: 85.0,
    freeze_enabled: false,
    float_cents: 0.0,
    initialized: false,
};


#[inline(always)]
fn scrub_f32(x: f32) -> f32 {
    let bits = x.to_bits();
    let exp = (bits >> 23) & 0xFF;
    if exp == 0 || exp == 255 { 0.0 } else { x }
}


fn sin_f32(mut x: f32) -> f32 {
    const TWO_PI: f32 = 2.0 * PI;
    let k = (x / TWO_PI) as i32;
    x -= (k as f32) * TWO_PI;
    if x > PI { x -= TWO_PI; } else if x < -PI { x += TWO_PI; }
    if x > PI * 0.5 { x = PI - x; } else if x < -PI * 0.5 { x = -PI - x; }
    let x2 = x * x;
    x * (1.0 - x2 * (0.16666667 - x2 * (0.008333334 - x2 * (0.0001984127 - x2 * 2.7557319e-6))))
}


fn cos_f32(x: f32) -> f32 {
    sin_f32(x + PI * 0.5)
}


fn log2_pos_ge1(x: f32) -> f32 {
    let bits = x.to_bits();
    let exp = ((bits >> 23) & 0xFF) as i32 - 127;
    let mant_bits = (bits & 0x007F_FFFF) | 0x3F80_0000;
    let m = f32::from_bits(mant_bits);
    let y = (m - 1.0) / (m + 1.0);
    let y2 = y * y;
    let ln_m = 2.0 * y * (1.0 + y2 * (0.33333334 + y2 * (0.2 + y2 * 0.14285715)));
    (exp as f32) + ln_m * 1.44269504
}



// Division-free IEEE-754 power-to-dB for positive normal f32:
// Degree-5 Chebyshev minimax for `10 * log10(m)` on `m in [1, 2)` centered at `u = m - 1.5`
// (max_err = 0.000050 dB, zero f32.div, zero branch; c0 = 1.7608773 folded into `norm_db_c0`).
const LOG10_C0: f32 = 1.7608773;
const LOG10_C1: f32 = 2.8953168;
const LOG10_C2: f32 = -0.9625666;
const LOG10_C3: f32 = 0.4274791;
const LOG10_C4: f32 = -0.2407524;
const LOG10_C5: f32 = 0.1294578;

#[inline(always)]
fn power_to_db_pos(x: f32, norm_db_c0: f32) -> f32 {
    let bits = x.to_bits();
    let exp = ((bits >> 23) & 0xFF) as i32 - 127;
    let m = f32::from_bits((bits & 0x007F_FFFF) | 0x3F80_0000);
    let u = m - 1.5;
    let poly = u * (LOG10_C1 + u * (LOG10_C2 + u * (LOG10_C3 + u * (LOG10_C4 + u * LOG10_C5))));
    (exp as f32) * 3.01029995 + poly + norm_db_c0
}

// Symmetric Logarithmic Identity: log2(A/B) = -log2(B/A) for x < 1.0
fn log2_sym(x: f32) -> f32 {
    if x <= 0.0 || !x.is_finite() { return 0.0; }
    if x < 1.0 { -log2_pos_ge1(1.0 / x) } else { log2_pos_ge1(x) }
}


fn exp2_f32(x: f32) -> f32 {
    let clamped = if x < -120.0 { -120.0 } else if x > 120.0 { 120.0 } else { x };
    let floor_i = if clamped >= 0.0 {
        clamped as i32
    } else {
        let t = clamped as i32;
        if (t as f32) == clamped { t } else { t - 1 }
    };
    let frac = clamped - (floor_i as f32);
    let z = frac * 0.69314718;
    let p = 1.0 + z * (1.0 + z * (0.5 + z * (0.16666667 + z * (0.041666668 + z * 0.008333334))));
    let exp_bits = ((floor_i + 127) as u32) << 23;
    f32::from_bits(exp_bits) * p
}


#[no_mangle]
#[inline(never)]
extern "C" fn __rattle_f32_sqrt(x: f32) -> f32 {
    if x <= 0.0 { return 0.0; }
    // Fallback when built without rattle_wasm_opt; rattle_wasm_opt lowers every
    // call site to a single hardware `f32.sqrt` (0x91) instruction and DCEs this body.
    let mut g = f32::from_bits((x.to_bits() >> 1) + 0x1FC0_0000);
    g = 0.5 * (g + x / g);
    g = 0.5 * (g + x / g);
    g = 0.5 * (g + x / g);
    g
}


#[inline(always)]
fn sqrt_f32(x: f32) -> f32 {
    if x <= 0.0 { 0.0 } else { __rattle_f32_sqrt(x) }
}


#[no_mangle] pub extern "C" fn get_build_version() -> i32 { 201 }
#[no_mangle] pub extern "C" fn get_ptr_fft_mag() -> usize { unsafe { (&raw const MEM.fft_mag) as usize } }
#[no_mangle] pub extern "C" fn get_ptr_noise() -> usize { unsafe { (&raw const MEM.noise_floor) as usize } }
#[no_mangle] pub extern "C" fn get_ptr_stats() -> usize { unsafe { (&raw const MEM.stats) as usize } }
#[no_mangle] pub extern "C" fn get_ptr_harmonics() -> usize { unsafe { (&raw const MEM.harmonics) as usize } }
#[no_mangle] pub extern "C" fn get_ptr_stretch() -> usize { unsafe { (&raw const MEM.stretch) as usize } }
#[no_mangle] pub extern "C" fn get_ptr_cos() -> usize { unsafe { (&raw const MEM.cos_tbl) as usize } }
#[no_mangle] pub extern "C" fn get_ptr_b_curve() -> usize { unsafe { (&raw const MEM.b_curve) as usize } }
#[no_mangle] pub extern "C" fn get_ptr_temperament() -> usize { unsafe { (&raw const MEM.temperament) as usize } }
#[no_mangle] pub extern "C" fn get_ptr_ring_buf() -> usize { unsafe { (&raw const MEM.ring_buf) as usize } }
#[no_mangle] pub extern "C" fn get_ptr_health() -> usize { unsafe { (&raw const MEM.health_in) as usize } }
#[no_mangle] pub extern "C" fn get_ptr_canary() -> usize { unsafe { (&raw const MEM.canary_pre) as usize } }


#[no_mangle]
pub extern "C" fn init() {
    unsafe {
        for i in 0..Q4 {
            let mut x = i as u32;
            let mut r = 0u32;
            for _ in 0..7 { r = (r << 2) | (x & 3); x >>= 2; }
            MEM.bitrev[i] = r as u16;
        }
        let step = 2.0 * PI / (FFT_SIZE as f32);
        for k in 0..QUARTER_FFT {
            let angle = (k as f32) * step;
            MEM.cos_tbl[k] = cos_f32(angle);
        }
        MEM.cos_tbl[QUARTER_FFT] = 0.0;

        for i in 0..HALF_FFT {
            MEM.noise_floor[i] = -150.0;
            MEM.fft_mag[i] = -150.0;
        }
        for m in 0..128 {
            if m >= 21 && m <= 108 {
                MEM.b_curve[m] = default_b(m);
            } else {
                MEM.b_curve[m] = 0.0001;
            }
            MEM.stretch[m] = 0.0;
        }
        for i in 0..12 { MEM.temperament[i] = 0.0; }
        for i in 0..RING_SIZE { MEM.ring_buf[i] = 0.0; }
        for i in 0..16 { MEM.stats[i] = 0.0; }
        for i in 0..(MAX_HARMONICS * 4) { MEM.harmonics[i] = 0.0; }
        MEM.canary_pre = CANARY_MAGIC;
        MEM.canary_post = CANARY_MAGIC;
        MEM.health_in = 0.0;
        MEM.health_out = 0.0;
        CFG.startup_frames = 0;
        CFG.lock_frames = 0;
        CFG.last_midi = -1;
        CFG.pll_phase = 0.0;
        CFG.onset_age = 999;
        CFG.active_len = FFT_SIZE;
        CFG.hop_samples = 256;
        CFG.locked_midi = 0;
        CFG.locked_range_cents = 85.0;
        CFG.freeze_enabled = false;
        CFG.float_cents = 0.0;
        CFG.initialized = true;
    }
}


#[no_mangle] pub extern "C" fn set_sample_rate(sr: f32) { if sr >= 8000.0 && sr <= 192000.0 { unsafe { CFG.sample_rate = sr; } } }
#[no_mangle] pub extern "C" fn set_ref_pitch(hz: f32) { if hz >= 400.0 && hz <= 480.0 { unsafe { CFG.ref_pitch = hz; } } }
#[no_mangle] pub extern "C" fn set_params(prom: f32, clarity: f32, sub_tol: f32, bass_snr: f32, grace: i32) {
    unsafe {
        CFG.prominence_db = scrub_f32(prom);
        CFG.clarity_thresh = scrub_f32(clarity);
        CFG.sub_tol_db = scrub_f32(sub_tol);
        CFG.bass_snr_db = scrub_f32(bass_snr);
        CFG.grace_frames = if grace < 0 { 0 } else { grace };
    }
}
#[no_mangle] pub extern "C" fn set_transient_params(thresh: f32, treble_comp: f32) {
    unsafe { CFG.trans_thresh_db = scrub_f32(thresh); CFG.treble_comp = scrub_f32(treble_comp); }
}
#[no_mangle] pub extern "C" fn set_noise_params(n_att: f32, n_rel: f32, n_hold: f32, g_att: f32, g_rel: f32) {
    unsafe {
        CFG.noise_att = scrub_f32(n_att); CFG.noise_rel = scrub_f32(n_rel);
        CFG.noise_hold = scrub_f32(n_hold); CFG.gate_att = scrub_f32(g_att); CFG.gate_rel = scrub_f32(g_rel);
    }
}
#[no_mangle] pub extern "C" fn set_env_reset(sec: f32) { unsafe { CFG.env_reset_sec = scrub_f32(sec); } }
#[no_mangle] pub extern "C" fn set_pure12(enabled: i32) { unsafe { CFG.pure12 = if enabled != 0 { 1 } else { 0 }; } }
#[no_mangle] pub extern "C" fn set_stretch_mult(mult: f32) { unsafe { CFG.stretch_mult = scrub_f32(mult); } }
#[no_mangle] pub extern "C" fn set_hop_samples(hop: i32) {
    unsafe { CFG.hop_samples = hop.clamp(64, 8192); }
}
#[no_mangle] pub extern "C" fn set_locked_midi(midi: i32, range_cents: f32) {
    unsafe {
        CFG.locked_midi = if midi >= 21 && midi <= 108 { midi } else { 0 };
        let rc = scrub_f32(range_cents);
        CFG.locked_range_cents = if rc >= 25.0 && rc <= 300.0 { rc } else { 85.0 };
    }
}
/// Indicator Freeze: when enabled (1), holds the last locked reading in `MEM.stats`
/// instead of clearing on silence/decay so the tuner can inspect the reading hands-free.
#[no_mangle] pub extern "C" fn set_freeze(enabled: i32) {
    unsafe { CFG.freeze_enabled = enabled != 0; }
}
/// Float the Pitch: applies a temporary global cents offset (clamped [-100, +100]) to
/// target pitch without mutating `ref_pitch` or the saved stretch curve.
#[no_mangle] pub extern "C" fn set_float_offset(cents: f32) {
    let c = scrub_f32(cents);
    unsafe { CFG.float_cents = if c >= -100.0 && c <= 100.0 { c } else { 0.0 }; }
}
#[no_mangle] pub extern "C" fn set_temperament_offset(note_idx: i32, cents: f32) {
    if note_idx >= 0 && note_idx < 12 { unsafe { MEM.temperament[note_idx as usize] = scrub_f32(cents); } }
}
#[inline(never)]
fn default_b(m: usize) -> f32 {
    let c = m.clamp(21, 108) as f32;
    if m < 42 {
        0.00008 * exp2_f32((42.0 - c) * 0.105)
    } else {
        0.00008 * exp2_f32((c - 42.0) * 0.095)
    }
}

#[inline(never)]
fn interp_b_section(keys: &[usize], lo: usize, hi: usize) {
    unsafe {
        if keys.is_empty() {
            for m in lo..=hi { MEM.b_curve[m] = default_b(m); }
            return;
        }
        let k_first = keys[0];
        let k_last = keys[keys.len() - 1];
        let s_first = MEM.b_curve[k_first] / default_b(k_first);
        if keys.len() == 1 {
            for m in lo..=hi { MEM.b_curve[m] = default_b(m) * s_first; }
            return;
        }
        let s_last = MEM.b_curve[k_last] / default_b(k_last);
        let mut seg = 0usize;
        for m in lo..=hi {
            if m <= k_first {
                MEM.b_curve[m] = default_b(m) * s_first;
            } else if m >= k_last {
                MEM.b_curve[m] = default_b(m) * s_last;
            } else {
                while seg + 1 < keys.len() && keys[seg + 1] <= m { seg += 1; }
                let k1 = keys[seg];
                let k2 = keys[seg + 1];
                if k1 == m || k1 == k2 { continue; }
                let lb1 = log2_sym(MEM.b_curve[k1]);
                let lb2 = log2_sym(MEM.b_curve[k2]);
                let pct = ((m - k1) as f32) / ((k2 - k1) as f32);
                MEM.b_curve[m] = exp2_f32(lb1 + pct * (lb2 - lb1));
            }
        }
    }
}

/// Interpolate sparse positive anchors in `MEM.b_curve[21..=108]` in-place using
/// bass-break detection (36..=52) and log-space ratio-anchored sections.
/// Returns the detected bass-break MIDI key (default 42 / F#2).
#[no_mangle]
pub extern "C" fn interpolate_b_curve() -> i32 {
    unsafe {
        let mut keys = [0usize; 88];
        let mut n = 0usize;
        for m in 21..=108 {
            if MEM.b_curve[m] > 0.0 {
                keys[n] = m;
                n += 1;
            }
        }
        if n == 0 {
            for m in 21..=108 { MEM.b_curve[m] = default_b(m); }
            return 42;
        }
        // Detect bass-to-tenor wound->plain break in MIDI 36..=52 (ln drop < -0.25 => log2 drop < -0.36067)
        let mut break_midi = 42usize;
        let mut best_drop = -0.36067376f32;
        let mut prev_k: Option<usize> = None;
        for &k in &keys[..n] {
            if k >= 36 && k <= 52 {
                if let Some(pk) = prev_k {
                    if k - pk <= 6 {
                        let drop = log2_sym(MEM.b_curve[k] / MEM.b_curve[pk]);
                        if drop < best_drop {
                            best_drop = drop;
                            break_midi = (pk + k + 1) >> 1;
                        }
                    }
                }
                prev_k = Some(k);
            }
        }
        let mut split = 0usize;
        while split < n && keys[split] < break_midi { split += 1; }
        if split > 0 && split < n {
            interp_b_section(&keys[..split], 21, break_midi - 1);
            interp_b_section(&keys[split..n], break_midi, 108);
        } else {
            interp_b_section(&keys[..n], 21, 108);
        }
        break_midi as i32
    }
}

#[no_mangle] pub extern "C" fn set_b_value(midi: i32, b: f32) {
    if midi >= 0 && midi < 128 {
        let clean = scrub_f32(b);
        unsafe { MEM.b_curve[midi as usize] = if clean > 0.0 { clean } else { 0.0 }; }
    }
}


#[no_mangle]
pub extern "C" fn health_check() -> i32 {
    unsafe {
        let v = scrub_f32(MEM.health_in);
        MEM.health_out = v * 2.0;
        if MEM.canary_pre == CANARY_MAGIC && MEM.canary_post == CANARY_MAGIC { 1 } else { 0 }
    }
}


#[no_mangle]
pub extern "C" fn calculate_optimal_curve() {
    unsafe {
        let ref_hz = CFG.ref_pitch;
        let mult = CFG.stretch_mult;
        let pure12 = CFG.pure12 != 0;
        let b_ref = if MEM.b_curve[69] > 0.0 { MEM.b_curve[69] } else { 0.00022 };


        let get_b = |idx: usize| -> f32 {
            let c = idx.clamp(21, 108);
            if MEM.b_curve[c] > 0.0 { MEM.b_curve[c] } else { b_ref }
        };


        // Global Weighted Least-Squares Coincidence-Partial Solver (Traditional Stretched ET):
        // Minimizes sum_k w_k * ((x[j] - x[i]) - d_k)^2 + lam_s * sum (x[m] - x[m-1])^2
        // across octaves (2:1, 4:2, 6:3), twelfths (3:1, 6:2), double octaves (4:1), and
        // fifths (3:2) with smoothly tapered register weights, pinned at x[69] = 0.0c.
        let mut x = [0.0f32; 128];
        let mut diag = [0.0f32; 128];
        let mut rhs = [0.0f32; 128];


        let mut w12 = [0.0f32; 128]; let mut d12 = [0.0f32; 128];
        let mut w19 = [0.0f32; 128]; let mut d19 = [0.0f32; 128];
        let mut w24 = [0.0f32; 128]; let mut d24 = [0.0f32; 128];
        let mut w7  = [0.0f32; 128]; let mut d7  = [0.0f32; 128];


        // 1. Octaves (m -> m+12): smoothly tapered 2:1 / 4:2 / 6:3 blend
        for m in 21..=96 {
            let b_lo = get_b(m);
            let b_hi = get_b(m + 12);
            let o21 = 600.0 * log2_sym((1.0 + 4.0 * b_lo) / (1.0 + b_hi));
            let o42 = 600.0 * log2_sym((1.0 + 16.0 * b_lo) / (1.0 + 4.0 * b_hi));
            let o63 = 600.0 * log2_sym((1.0 + 36.0 * b_lo) / (1.0 + 9.0 * b_hi));
            let mf = m as f32;
            let a63 = ((46.0 - mf) / 20.0).clamp(0.0, 1.0) * 0.45;
            let a21 = ((mf - 56.0) / 24.0).clamp(0.0, 1.0) * 0.80 + 0.15;
            let a42 = (1.0 - a63 - a21).max(0.0);
            let norm = (a21 + a42 + a63).max(1e-6);
            w12[m] = if pure12 { 1.6 } else { 3.0 };
            d12[m] = (a21 * o21 + a42 * o42 + a63 * o63) / norm;
        }


        // 2. Twelfths (m -> m+19): 3:1 in mid/treble, 6:2 in bass/tenor
        let tw_base = if pure12 { 1.9550009 } else { 0.0 };
        for m in 21..=89 {
            let b_lo = get_b(m);
            let b_hi = get_b(m + 19);
            let t31 = tw_base + 600.0 * log2_sym((1.0 + 9.0 * b_lo) / (1.0 + b_hi));
            let t62 = tw_base + 600.0 * log2_sym((1.0 + 36.0 * b_lo) / (1.0 + 4.0 * b_hi));
            let a62 = ((56.0 - (m as f32)) / 24.0).clamp(0.0, 1.0) * 0.70;
            w19[m] = if pure12 { 2.4 } else { 0.75 };
            d19[m] = (1.0 - a62) * t31 + a62 * t62;
        }


        // 3. Double Octaves (m -> m+24): 4:1 partial coincidence (tapered smoothly from C2..C6)
        for m in 36..=84 {
            let b_lo = get_b(m);
            let b_hi = get_b(m + 24);
            let ramp = (((m as f32) - 36.0) / 24.0).clamp(0.0, 1.0);
            w24[m] = 0.25 + 2.15 * ramp;
            d24[m] = 600.0 * log2_sym((1.0 + 16.0 * b_lo) / (1.0 + b_hi));
        }


        // 4. Fifths (m -> m+7): gentle bell-tapered anchor across A2..E5
        for m in 40..=80 {
            let b_lo = get_b(m);
            let b_hi = get_b(m + 7);
            let dist = ((m as f32) - 60.0).abs() / 20.0;
            w7[m] = 0.35 * (1.0 - dist).clamp(0.0, 1.0);
            d7[m] = 600.0 * log2_sym((1.0 + 9.0 * b_lo) / (1.0 + 4.0 * b_hi));
        }


        let lam_s = 0.12f32;
        for m in 21..=108 {
            let mut dg = 0.0f32;
            let mut rh = 0.0f32;
            if m <= 96  { dg += w12[m]; rh -= w12[m] * d12[m]; }
            if m <= 89  { dg += w19[m]; rh -= w19[m] * d19[m]; }
            if m <= 84  { dg += w24[m]; rh -= w24[m] * d24[m]; }
            if m <= 101 { dg += w7[m];  rh -= w7[m]  * d7[m]; }
            if m >= 33 { dg += w12[m - 12]; rh += w12[m - 12] * d12[m - 12]; }
            if m >= 40 { dg += w19[m - 19]; rh += w19[m - 19] * d19[m - 19]; }
            if m >= 45 { dg += w24[m - 24]; rh += w24[m - 24] * d24[m - 24]; }
            if m >= 28 { dg += w7[m - 7];   rh += w7[m - 7]   * d7[m - 7]; }
            if m > 21  { dg += lam_s; }
            if m < 108 { dg += lam_s; }
            diag[m] = dg.max(1e-6);
            rhs[m] = rh;
        }


        for _iter in 0..110 {
            for m in 21..=108 {
                if m == 69 { x[69] = 0.0; continue; }
                let mut sum = rhs[m];
                if m <= 96  { sum += w12[m] * x[m + 12]; }
                if m <= 89  { sum += w19[m] * x[m + 19]; }
                if m <= 84  { sum += w24[m] * x[m + 24]; }
                if m <= 101 { sum += w7[m]  * x[m + 7]; }
                if m >= 33 { sum += w12[m - 12] * x[m - 12]; }
                if m >= 40 { sum += w19[m - 19] * x[m - 19]; }
                if m >= 45 { sum += w24[m - 24] * x[m - 24]; }
                if m >= 28 { sum += w7[m - 7]   * x[m - 7]; }
                if m > 21  { sum += lam_s * x[m - 1]; }
                if m < 108 { sum += lam_s * x[m + 1]; }
                let x_gs = sum / diag[m];
                x[m] = x[m] + 1.45 * (x_gs - x[m]);
            }
        }
        // 2 light 3-tap smoothing passes to eliminate any sub-0.1c lattice ripple, re-anchoring A4 = 0.0c
        for _p in 0..2 {
            let prev = x;
            for m in 22..=107 {
                x[m] = 0.25 * prev[m - 1] + 0.50 * prev[m] + 0.25 * prev[m + 1];
            }
        }
        let anchor = x[69];
        for m in 21..=108 { x[m] -= anchor; }
        x[69] = 0.0;


        let _ = ref_hz;
        let mut pc = 9usize; // 21 % 12 == 9 (A0)
        for m in 21..=108 {
            MEM.stretch[m] = scrub_f32(x[m] * mult + MEM.temperament[pc]);
            pc += 1;
            if pc == 12 { pc = 0; }
        }
    }
}


#[inline(always)]
unsafe fn sum_sq_ring(ring_p: *const f32, start: usize, lo: usize, hi: usize, mask: usize) -> f32 {
    #[cfg(target_feature = "simd128")]
    {
        use core::arch::wasm32::{
            f32x4_add, f32x4_extract_lane, f32x4_mul, f32x4_splat, i32x4_eq, i32x4_splat,
            u32x4_shr, v128_and, v128_andnot, v128_load, v128_or,
        };
        let v_exp_mask = i32x4_splat(0xFF);
        let v_zero = i32x4_splat(0);
        let v_max_exp = i32x4_splat(255);
        let mut acc = f32x4_splat(0.0);
        let mut i = lo;
        while i + 3 < hi {
            let idx = (start + i) & mask;
            if idx + 3 <= mask {
                let raw = v128_load(ring_p.add(idx).cast());
                let exp = v128_and(u32x4_shr(raw, 23), v_exp_mask);
                let bad = v128_or(i32x4_eq(exp, v_zero), i32x4_eq(exp, v_max_exp));
                let s = v128_andnot(raw, bad);
                acc = f32x4_add(acc, f32x4_mul(s, s));
                i += 4;
                continue;
            }
            break;
        }
        let mut sum = f32x4_extract_lane::<0>(acc)
            + f32x4_extract_lane::<1>(acc)
            + f32x4_extract_lane::<2>(acc)
            + f32x4_extract_lane::<3>(acc);
        while i < hi {
            let s = scrub_f32(*ring_p.add((start + i) & mask));
            sum += s * s;
            i += 1;
        }
        return sum;
    }
    #[cfg(not(target_feature = "simd128"))]
    {
        let mut sum = 0.0f32;
        for i in lo..hi {
            let s = scrub_f32(*ring_p.add((start + i) & mask));
            sum += s * s;
        }
        sum
    }
}

#[no_mangle]
pub extern "C" fn prepare_frame(ring_head: i32) {
    unsafe {
        let mask = RING_SIZE - 1;
        let start = ((ring_head as usize).wrapping_sub(FFT_SIZE)) & mask;
        FRAME_START = start;
        let ring_p = (&raw const MEM.ring_buf).cast::<f32>();

        // Onset-aware right-aligned Hann windowing: read directly from ring_buf (zero 128 KB unroll copy).
        let sq_new = sum_sq_ring(ring_p, start, FFT_SIZE - 2048, FFT_SIZE, mask);
        let sq_prev = sum_sq_ring(ring_p, start, FFT_SIZE - 6144, FFT_SIZE - 2048, mask);
        let mean_sq_new = sq_new * (1.0 / 2048.0);
        let mean_sq_prev = sq_prev * (1.0 / 4096.0);
        // Zero-cost silence gate: reuse sq_new/sq_prev over the newest 6144 samples,
        // and only probe older samples (step 16 = 1664 reads) when the tail is silent.
        let mut active_frame = (sq_new + sq_prev) >= 6.144e-7; // > -100 dBFS mean-sq
        if !active_frame {
            let mut k = 0usize;
            while k < FFT_SIZE - 6144 {
                if scrub_f32(*ring_p.add((start + k) & mask)).abs() >= 1.0e-5 { active_frame = true; break; }
                k += 16;
            }
        }
        LAST_FRAME_MAX_ABS = if active_frame { 1.0 } else { 0.0 };
        if CFG.onset_age >= 2 && mean_sq_new > 0.000064 && mean_sq_new > mean_sq_prev * 2.5 {
            CFG.onset_age = 0;
        }
        let active_len = match CFG.onset_age {
            0 => 12288,
            1 => 16384,
            2 => 20480,
            3 => 24576,
            4 => 28672,
            _ => FFT_SIZE,
        };
        CFG.active_len = active_len;
        if CFG.onset_age < 999 {
            CFG.onset_age += 1;
        }

    }
}


#[inline(never)]
fn perform_fft() {
    unsafe {
        let fft_re = (&raw mut MEM.fft_re).cast::<f32>();
        let fft_im = (&raw mut MEM.fft_im).cast::<f32>();
        let bitrev = (&raw const MEM.bitrev).cast::<u16>();
        let ring = (&raw const MEM.ring_buf).cast::<f32>();
        let fstart = FRAME_START;
        let rmask = RING_SIZE - 1;
        let cos_tbl = (&raw const MEM.cos_tbl).cast::<f32>();
        let tw_cos = |idx: usize| -> f32 {
            if idx <= QUARTER_FFT { *cos_tbl.add(idx) } else { -*cos_tbl.add(HALF_FFT - idx) }
        };
        let tw_sin = |idx: usize| -> f32 {
            if idx <= QUARTER_FFT { -*cos_tbl.add(QUARTER_FFT - idx) } else { -*cos_tbl.add(idx - QUARTER_FFT) }
        };
        let fft_mag = (&raw mut MEM.fft_mag).cast::<f32>();
        let noise_floor = (&raw mut MEM.noise_floor).cast::<f32>();


        // Real-input FFT: pack N=32768 real samples into M=N/2=16384 complex samples
        // z[k] = x[2k] + i * x[2k+1], cutting FFT butterfly & memory work nearly in half.
        let active_len = CFG.active_len.clamp(8192, FFT_SIZE) & !1;
        if active_len >= FFT_SIZE {
            // Fused windowing + real-to-complex packing + base-4 digit reversal + Radix-4 Stage len=4:
            // Since bitrev is base-4 (4^7 = 16384), for k in 0..4096:
            //   bitrev[k + q*4096] = bitrev[k] + q  (q = 0..3)
            // Eliminates the entire len=4 memory pass (256 KB traffic) & cuts bitrev loads by 4x.
            const S1: usize = FFT_SIZE >> 2;
            const S2: usize = FFT_SIZE >> 1;
            const S3: usize = S1 + S2;
            for k in 0..Q4 {
                let r = *bitrev.add(k) as usize;
                let i0 = k << 1;
                // Exact periodic Hann computed branchlessly from quarter-wave cos_tbl (zero 64 KB table).
                let x0r = scrub_f32(*ring.add((fstart + i0) & rmask)) * (0.5 * (1.0 - *cos_tbl.add(i0)));
                let x0i = scrub_f32(*ring.add((fstart + i0 + 1) & rmask)) * (0.5 * (1.0 - *cos_tbl.add(i0 + 1)));
                let x1r = scrub_f32(*ring.add((fstart + i0 + S1) & rmask)) * (0.5 * (1.0 + *cos_tbl.add(HALF_FFT - (i0 + S1))));
                let x1i = scrub_f32(*ring.add((fstart + i0 + S1 + 1) & rmask)) * (0.5 * (1.0 + *cos_tbl.add(HALF_FFT - (i0 + S1 + 1))));
                let x2r = scrub_f32(*ring.add((fstart + i0 + S2) & rmask)) * (0.5 * (1.0 + *cos_tbl.add((i0 + S2) - HALF_FFT)));
                let x2i = scrub_f32(*ring.add((fstart + i0 + S2 + 1) & rmask)) * (0.5 * (1.0 + *cos_tbl.add((i0 + S2 + 1) - HALF_FFT)));
                let x3r = scrub_f32(*ring.add((fstart + i0 + S3) & rmask)) * (0.5 * (1.0 - *cos_tbl.add(FFT_SIZE - (i0 + S3))));
                let x3i = scrub_f32(*ring.add((fstart + i0 + S3 + 1) & rmask)) * (0.5 * (1.0 - *cos_tbl.add(FFT_SIZE - (i0 + S3 + 1))));

                let a0r = x0r + x2r;
                let a0i = x0i + x2i;
                let a1r = x0r - x2r;
                let a1i = x0i - x2i;
                let b0r = x1r + x3r;
                let b0i = x1i + x3i;
                let b1r = x1r - x3r;
                let b1i = x1i - x3i;

                #[cfg(target_feature = "simd128")]
                {
                    use core::arch::wasm32::{f32x4, v128_store};
                    v128_store(fft_re.add(r) as *mut _, f32x4(a0r + b0r, a1r + b1i, a0r - b0r, a1r - b1i));
                    v128_store(fft_im.add(r) as *mut _, f32x4(a0i + b0i, a1i - b1r, a0i - b0i, a1i + b1r));
                }
                #[cfg(not(target_feature = "simd128"))]
                {
                    *fft_re.add(r) = a0r + b0r;
                    *fft_im.add(r) = a0i + b0i;
                    *fft_re.add(r + 1) = a1r + b1i;
                    *fft_im.add(r + 1) = a1i - b1r;
                    *fft_re.add(r + 2) = a0r - b0r;
                    *fft_im.add(r + 2) = a0i - b0i;
                    *fft_re.add(r + 3) = a1r - b1i;
                    *fft_im.add(r + 3) = a1i + b1r;
                }
            }
        } else {
            let pad = FFT_SIZE - active_len;
            let pad_k = pad >> 1;
            let ratio = (FFT_SIZE as f32) / (active_len as f32);
            for k in 0..pad_k {
                let rev = (*bitrev.add(k & (Q4 - 1)) as usize) + (k >> 12);
                *fft_re.add(rev) = 0.0;
                *fft_im.add(rev) = 0.0;
            }
            for k in pad_k..HALF_FFT {
                let rev = (*bitrev.add(k & (Q4 - 1)) as usize) + (k >> 12);
                let i2 = k << 1;
                let j0 = i2 - pad;
                let h0_idx = (((j0 as f32) * ratio) as usize).min(FFT_SIZE - 1);
                let h1_idx = ((((j0 + 1) as f32) * ratio) as usize).min(FFT_SIZE - 1);
                let w0 = 0.5 * (1.0 - tw_cos(if h0_idx < HALF_FFT { h0_idx } else { FFT_SIZE - 1 - h0_idx }));
                let w1 = 0.5 * (1.0 - tw_cos(if h1_idx < HALF_FFT { h1_idx } else { FFT_SIZE - 1 - h1_idx }));
                *fft_re.add(rev) = scrub_f32(*ring.add((fstart + i2) & rmask)) * w0;
                *fft_im.add(rev) = scrub_f32(*ring.add((fstart + i2 + 1) & rmask)) * w1;
            }
            // Radix-4 Stage len=4 for zero-padded short-window frames
            let mut i = 0usize;
            while i < HALF_FFT {
                let x0r = *fft_re.add(i);
                let x0i = *fft_im.add(i);
                let x1r = *fft_re.add(i + 1);
                let x1i = *fft_im.add(i + 1);
                let x2r = *fft_re.add(i + 2);
                let x2i = *fft_im.add(i + 2);
                let x3r = *fft_re.add(i + 3);
                let x3i = *fft_im.add(i + 3);
                let a0r = x0r + x2r;
                let a0i = x0i + x2i;
                let a1r = x0r - x2r;
                let a1i = x0i - x2i;
                let b0r = x1r + x3r;
                let b0i = x1i + x3i;
                let b1r = x1r - x3r;
                let b1i = x1i - x3i;
                *fft_re.add(i) = a0r + b0r;
                *fft_im.add(i) = a0i + b0i;
                *fft_re.add(i + 2) = a0r - b0r;
                *fft_im.add(i + 2) = a0i - b0i;
                *fft_re.add(i + 1) = a1r + b1i;
                *fft_im.add(i + 1) = a1i - b1r;
                *fft_re.add(i + 3) = a1r - b1i;
                *fft_im.add(i + 3) = a1i + b1r;
                i += 4;
            }
        }


        // Radix-4 Stage len = 16 fast path: hoist the 3 non-trivial twiddles out of the 1024-block loop
        {
            const S16: usize = FFT_SIZE / 16;
            let w1r_1 = tw_cos(S16);
            let w1i_1 = tw_sin(S16);
            let w2r_1 = tw_cos(S16 * 2);
            let w2i_1 = tw_sin(S16 * 2);
            let w3r_1 = w1r_1 * w2r_1 - w1i_1 * w2i_1;
            let w3i_1 = w1r_1 * w2i_1 + w1i_1 * w2r_1;


            let w1r_2 = w2r_1;
            let w1i_2 = w2i_1;
            let w2r_2 = tw_cos(S16 * 4);
            let w2i_2 = tw_sin(S16 * 4);
            let w3r_2 = w1r_2 * w2r_2 - w1i_2 * w2i_2;
            let w3i_2 = w1r_2 * w2i_2 + w1i_2 * w2r_2;


            let w1r_3 = w3r_1;
            let w1i_3 = w3i_1;
            let w2r_3 = w3r_2;
            let w2i_3 = w3i_2;
            let w3r_3 = w1r_3 * w2r_3 - w1i_3 * w2i_3;
            let w3i_3 = w1r_3 * w2i_3 + w1i_3 * w2r_3;


            #[cfg(target_feature = "simd128")]
            {
                use core::arch::wasm32::{f32x4, f32x4_add, f32x4_mul, f32x4_sub, v128_load, v128_store};
                let w1r = f32x4(1.0, w1r_1, w1r_2, w1r_3);
                let w1i = f32x4(0.0, w1i_1, w1i_2, w1i_3);
                let w2r = f32x4(1.0, w2r_1, w2r_2, w2r_3);
                let w2i = f32x4(0.0, w2i_1, w2i_2, w2i_3);
                let w3r = f32x4(1.0, w3r_1, w3r_2, w3r_3);
                let w3i = f32x4(0.0, w3i_1, w3i_2, w3i_3);
                let mut i = 0usize;
                while i < HALF_FFT {
                    let t0r = v128_load(fft_re.add(i) as *const _);
                    let t0i = v128_load(fft_im.add(i) as *const _);
                    let x1r = v128_load(fft_re.add(i + 4) as *const _);
                    let x1i = v128_load(fft_im.add(i + 4) as *const _);
                    let x2r = v128_load(fft_re.add(i + 8) as *const _);
                    let x2i = v128_load(fft_im.add(i + 8) as *const _);
                    let x3r = v128_load(fft_re.add(i + 12) as *const _);
                    let x3i = v128_load(fft_im.add(i + 12) as *const _);
                    let t1r = f32x4_sub(f32x4_mul(w1r, x1r), f32x4_mul(w1i, x1i));
                    let t1i = f32x4_add(f32x4_mul(w1r, x1i), f32x4_mul(w1i, x1r));
                    let t2r = f32x4_sub(f32x4_mul(w2r, x2r), f32x4_mul(w2i, x2i));
                    let t2i = f32x4_add(f32x4_mul(w2r, x2i), f32x4_mul(w2i, x2r));
                    let t3r = f32x4_sub(f32x4_mul(w3r, x3r), f32x4_mul(w3i, x3i));
                    let t3i = f32x4_add(f32x4_mul(w3r, x3i), f32x4_mul(w3i, x3r));
                    let a0r = f32x4_add(t0r, t2r);
                    let a0i = f32x4_add(t0i, t2i);
                    let a1r = f32x4_sub(t0r, t2r);
                    let a1i = f32x4_sub(t0i, t2i);
                    let b0r = f32x4_add(t1r, t3r);
                    let b0i = f32x4_add(t1i, t3i);
                    let b1r = f32x4_sub(t1r, t3r);
                    let b1i = f32x4_sub(t1i, t3i);
                    v128_store(fft_re.add(i) as *mut _, f32x4_add(a0r, b0r));
                    v128_store(fft_im.add(i) as *mut _, f32x4_add(a0i, b0i));
                    v128_store(fft_re.add(i + 8) as *mut _, f32x4_sub(a0r, b0r));
                    v128_store(fft_im.add(i + 8) as *mut _, f32x4_sub(a0i, b0i));
                    v128_store(fft_re.add(i + 4) as *mut _, f32x4_add(a1r, b1i));
                    v128_store(fft_im.add(i + 4) as *mut _, f32x4_sub(a1i, b1r));
                    v128_store(fft_re.add(i + 12) as *mut _, f32x4_sub(a1r, b1i));
                    v128_store(fft_im.add(i + 12) as *mut _, f32x4_add(a1i, b1r));
                    i += 16;
                }
            }
            #[cfg(not(target_feature = "simd128"))]
            {
            let mut i = 0usize;
            while i < HALF_FFT {
                // j = 0 (all twiddles 1)
                let (t0r, t0i) = (*fft_re.add(i), *fft_im.add(i));
                let (t1r, t1i) = (*fft_re.add(i + 4), *fft_im.add(i + 4));
                let (t2r, t2i) = (*fft_re.add(i + 8), *fft_im.add(i + 8));
                let (t3r, t3i) = (*fft_re.add(i + 12), *fft_im.add(i + 12));
                let (a0r, a0i, a1r, a1i) = (t0r + t2r, t0i + t2i, t0r - t2r, t0i - t2i);
                let (b0r, b0i, b1r, b1i) = (t1r + t3r, t1i + t3i, t1r - t3r, t1i - t3i);
                *fft_re.add(i) = a0r + b0r; *fft_im.add(i) = a0i + b0i;
                *fft_re.add(i + 8) = a0r - b0r; *fft_im.add(i + 8) = a0i - b0i;
                *fft_re.add(i + 4) = a1r + b1i; *fft_im.add(i + 4) = a1i - b1r;
                *fft_re.add(i + 12) = a1r - b1i; *fft_im.add(i + 12) = a1i + b1r;


                macro_rules! bfly16 {
                    ($j:expr, $w1r:expr, $w1i:expr, $w2r:expr, $w2i:expr, $w3r:expr, $w3i:expr) => {{
                        let i0 = i + $j;
                        let i1 = i0 + 4;
                        let i2 = i0 + 8;
                        let i3 = i0 + 12;
                        let (t0r, t0i) = (*fft_re.add(i0), *fft_im.add(i0));
                        let (x1r, x1i) = (*fft_re.add(i1), *fft_im.add(i1));
                        let (x2r, x2i) = (*fft_re.add(i2), *fft_im.add(i2));
                        let (x3r, x3i) = (*fft_re.add(i3), *fft_im.add(i3));
                        let (t1r, t1i) = ($w1r * x1r - $w1i * x1i, $w1r * x1i + $w1i * x1r);
                        let (t2r, t2i) = ($w2r * x2r - $w2i * x2i, $w2r * x2i + $w2i * x2r);
                        let (t3r, t3i) = ($w3r * x3r - $w3i * x3i, $w3r * x3i + $w3i * x3r);
                        let (a0r, a0i, a1r, a1i) = (t0r + t2r, t0i + t2i, t0r - t2r, t0i - t2i);
                        let (b0r, b0i, b1r, b1i) = (t1r + t3r, t1i + t3i, t1r - t3r, t1i - t3i);
                        *fft_re.add(i0) = a0r + b0r; *fft_im.add(i0) = a0i + b0i;
                        *fft_re.add(i2) = a0r - b0r; *fft_im.add(i2) = a0i - b0i;
                        *fft_re.add(i1) = a1r + b1i; *fft_im.add(i1) = a1i - b1r;
                        *fft_re.add(i3) = a1r - b1i; *fft_im.add(i3) = a1i + b1r;
                    }};
                }
                bfly16!(1, w1r_1, w1i_1, w2r_1, w2i_1, w3r_1, w3i_1);
                bfly16!(2, w1r_2, w1i_2, w2r_2, w2i_2, w3r_2, w3i_2);
                bfly16!(3, w1r_3, w1i_3, w2r_3, w2i_3, w3r_3, w3i_3);
                i += 16;
            }
            }
        }


        // Radix-4 Stages len = 64, 256, 1024, 4096, 16384
        // Keep i-outer/j-inner for L1 cache locality; derive w2 = w1^2 to eliminate 2 table loads/butterfly.
        #[cfg(target_feature = "simd128")]
        {
            use core::arch::wasm32::{f32x4, f32x4_add, f32x4_mul, f32x4_sub, v128_load, v128_store};
            let mut len = 64usize;
            while len <= HALF_FFT {
                let q = len >> 2;
                let step = FFT_SIZE / len;
                let s2 = step + step;
                let s3 = s2 + step;
                let step4 = step << 2;
                let mut i = 0usize;
                while i < HALF_FFT {
                    let mut j = 0usize;
                    let mut k = 0usize;
                    while j < q {
                        let i0 = i + j;
                        let i1 = i0 + q;
                        let i2 = i1 + q;
                        let i3 = i2 + q;

                        let w1r = f32x4(
                            tw_cos(k),
                            tw_cos(k + step),
                            tw_cos(k + s2),
                            tw_cos(k + s3),
                        );
                        let w1i = f32x4(
                            tw_sin(k),
                            tw_sin(k + step),
                            tw_sin(k + s2),
                            tw_sin(k + s3),
                        );
                        let w2r = f32x4_sub(f32x4_mul(w1r, w1r), f32x4_mul(w1i, w1i));
                        let wr_wi = f32x4_mul(w1r, w1i);
                        let w2i = f32x4_add(wr_wi, wr_wi);
                        let w3r = f32x4_sub(f32x4_mul(w1r, w2r), f32x4_mul(w1i, w2i));
                        let w3i = f32x4_add(f32x4_mul(w1r, w2i), f32x4_mul(w1i, w2r));

                        let t0r = v128_load(fft_re.add(i0) as *const _);
                        let t0i = v128_load(fft_im.add(i0) as *const _);
                        let x1r = v128_load(fft_re.add(i1) as *const _);
                        let x1i = v128_load(fft_im.add(i1) as *const _);
                        let x2r = v128_load(fft_re.add(i2) as *const _);
                        let x2i = v128_load(fft_im.add(i2) as *const _);
                        let x3r = v128_load(fft_re.add(i3) as *const _);
                        let x3i = v128_load(fft_im.add(i3) as *const _);

                        let t1r = f32x4_sub(f32x4_mul(w1r, x1r), f32x4_mul(w1i, x1i));
                        let t1i = f32x4_add(f32x4_mul(w1r, x1i), f32x4_mul(w1i, x1r));
                        let t2r = f32x4_sub(f32x4_mul(w2r, x2r), f32x4_mul(w2i, x2i));
                        let t2i = f32x4_add(f32x4_mul(w2r, x2i), f32x4_mul(w2i, x2r));
                        let t3r = f32x4_sub(f32x4_mul(w3r, x3r), f32x4_mul(w3i, x3i));
                        let t3i = f32x4_add(f32x4_mul(w3r, x3i), f32x4_mul(w3i, x3r));

                        let a0r = f32x4_add(t0r, t2r);
                        let a0i = f32x4_add(t0i, t2i);
                        let a1r = f32x4_sub(t0r, t2r);
                        let a1i = f32x4_sub(t0i, t2i);
                        let b0r = f32x4_add(t1r, t3r);
                        let b0i = f32x4_add(t1i, t3i);
                        let b1r = f32x4_sub(t1r, t3r);
                        let b1i = f32x4_sub(t1i, t3i);

                        v128_store(fft_re.add(i0) as *mut _, f32x4_add(a0r, b0r));
                        v128_store(fft_im.add(i0) as *mut _, f32x4_add(a0i, b0i));
                        v128_store(fft_re.add(i2) as *mut _, f32x4_sub(a0r, b0r));
                        v128_store(fft_im.add(i2) as *mut _, f32x4_sub(a0i, b0i));
                        v128_store(fft_re.add(i1) as *mut _, f32x4_add(a1r, b1i));
                        v128_store(fft_im.add(i1) as *mut _, f32x4_sub(a1i, b1r));
                        v128_store(fft_re.add(i3) as *mut _, f32x4_sub(a1r, b1i));
                        v128_store(fft_im.add(i3) as *mut _, f32x4_add(a1i, b1r));

                        j += 4;
                        k += step4;
                    }
                    i += len;
                }
                len <<= 2;
            }
        }
        #[cfg(not(target_feature = "simd128"))]
        {
        let mut len = 64usize;
        while len <= HALF_FFT {
            let q = len >> 2;
            let step = FFT_SIZE / len;
            let mut i = 0usize;
            while i < HALF_FFT {
                // j == 0 fast path: all twiddles are (1, 0)
                {
                    let i0 = i;
                    let i1 = i + q;
                    let i2 = i1 + q;
                    let i3 = i2 + q;
                    let t0r = *fft_re.add(i0);
                    let t0i = *fft_im.add(i0);
                    let t1r = *fft_re.add(i1);
                    let t1i = *fft_im.add(i1);
                    let t2r = *fft_re.add(i2);
                    let t2i = *fft_im.add(i2);
                    let t3r = *fft_re.add(i3);
                    let t3i = *fft_im.add(i3);
                    let a0r = t0r + t2r;
                    let a0i = t0i + t2i;
                    let a1r = t0r - t2r;
                    let a1i = t0i - t2i;
                    let b0r = t1r + t3r;
                    let b0i = t1i + t3i;
                    let b1r = t1r - t3r;
                    let b1i = t1i - t3i;
                    *fft_re.add(i0) = a0r + b0r;
                    *fft_im.add(i0) = a0i + b0i;
                    *fft_re.add(i2) = a0r - b0r;
                    *fft_im.add(i2) = a0i - b0i;
                    *fft_re.add(i1) = a1r + b1i;
                    *fft_im.add(i1) = a1i - b1r;
                    *fft_re.add(i3) = a1r - b1i;
                    *fft_im.add(i3) = a1i + b1r;
                }
                let mut k = step;
                for j in 1..q {
                    let i0 = i + j;
                    let i1 = i0 + q;
                    let i2 = i1 + q;
                    let i3 = i2 + q;

                    let w1r = tw_cos(k);
                    let w1i = tw_sin(k);
                    let w2r = w1r * w1r - w1i * w1i;
                    let wr_wi = w1r * w1i;
                    let w2i = wr_wi + wr_wi;
                    let w3r = w1r * w2r - w1i * w2i;
                    let w3i = w1r * w2i + w1i * w2r;

                    let t0r = *fft_re.add(i0);
                    let t0i = *fft_im.add(i0);
                    let x1r = *fft_re.add(i1);
                    let x1i = *fft_im.add(i1);
                    let x2r = *fft_re.add(i2);
                    let x2i = *fft_im.add(i2);
                    let x3r = *fft_re.add(i3);
                    let x3i = *fft_im.add(i3);

                    let t1r = w1r * x1r - w1i * x1i;
                    let t1i = w1r * x1i + w1i * x1r;
                    let t2r = w2r * x2r - w2i * x2i;
                    let t2i = w2r * x2i + w2i * x2r;
                    let t3r = w3r * x3r - w3i * x3i;
                    let t3i = w3r * x3i + w3i * x3r;

                    let a0r = t0r + t2r;
                    let a0i = t0i + t2i;
                    let a1r = t0r - t2r;
                    let a1i = t0i - t2i;
                    let b0r = t1r + t3r;
                    let b0i = t1i + t3i;
                    let b1r = t1r - t3r;
                    let b1i = t1i - t3i;

                    *fft_re.add(i0) = a0r + b0r;
                    *fft_im.add(i0) = a0i + b0i;
                    *fft_re.add(i2) = a0r - b0r;
                    *fft_im.add(i2) = a0i - b0i;
                    *fft_re.add(i1) = a1r + b1i;
                    *fft_im.add(i1) = a1i - b1r;
                    *fft_re.add(i3) = a1r - b1i;
                    *fft_im.add(i3) = a1i + b1r;

                    k += step;
                }
                i += len;
            }
            len <<= 2;
        }
        }


        // Unpack N/2 complex DFT Z[k] -> real DFT X[0..HALF_FFT] and convert power to dB
        // Exact power-to-dB identity: 20*log10(sqrt(p)*norm) = 10*log10(p) + 20*log10(norm)
        const BASE_NORM_DB: f32 = -84.288398; // 20.0 * log10(2.0 / 32768.0)
        let norm_db = if active_len >= FFT_SIZE {
            BASE_NORM_DB
        } else {
            BASE_NORM_DB + 6.0205999 * log2_sym((FFT_SIZE as f32) / (active_len as f32))
        };
        let n_att = CFG.noise_att;
        let n_rel = CFG.noise_rel;
        let upd_noise = n_att > 0.0 || n_rel > 0.0;


        // Bin 0 (DC): X[0] = Re(Z[0]) + Im(Z[0])
        {
            let x0 = *fft_re + *fft_im;
            let pwr0 = x0 * x0;
            let db0 = if pwr0 <= 1e-24 { -150.0 } else { power_to_db_pos(pwr0, norm_db + LOG10_C0).max(-150.0) };
            *fft_mag = db0;
            if upd_noise {
                let cur = *noise_floor;
                let alpha = if db0 > cur { n_att } else { n_rel };
                *noise_floor = cur + alpha * (db0 - cur);
            }
        }


        // Always unpack bins 1..base_hi (~0..4800 Hz) for peak scan & A0..B5 harmonics.
        // Defer 4800..9600 Hz (needed only for C6..C8 n>=2 partials) to unpack_fft_upper().
        let bin_hz = CFG.sample_rate / (FFT_SIZE as f32);
        let base_hi = (((4800.0 / bin_hz) as usize) + 16).min(HALF_FFT - 1);
        let needed_hi = (((9600.0 / bin_hz) as usize) + 16).min(HALF_FFT - 1);
        LAST_UNPACK_HI = base_hi;
        LAST_NEEDED_HI = needed_hi;
        LAST_NORM_DB = norm_db;
        LAST_UPD_NOISE = upd_noise;
        unpack_fft_range(1, base_hi, norm_db, n_att, n_rel, upd_noise);
    }
}

static mut FRAME_START: usize = 0;
static mut LAST_FRAME_MAX_ABS: f32 = 0.0;
static mut LAST_UNPACK_HI: usize = 0;
static mut LAST_NEEDED_HI: usize = 0;
static mut LAST_NORM_DB: f32 = -84.288398;
static mut LAST_UPD_NOISE: bool = false;

#[cfg(target_feature = "simd128")]
#[inline(never)]
unsafe fn unpack_fft_scalar_tail(
    start: usize,
    end: usize,
    is_upper: bool,
    unpack_norm_db: f32,
    n_att: f32,
    n_rel: f32,
    upd_noise: bool,
) {
    let fft_re = (&raw const MEM.fft_re).cast::<f32>();
    let fft_im = (&raw const MEM.fft_im).cast::<f32>();
    let cos_tbl = (&raw const MEM.cos_tbl).cast::<f32>();
    let fft_mag = (&raw mut MEM.fft_mag).cast::<f32>();
    let noise_floor = (&raw mut MEM.noise_floor).cast::<f32>();
    for idx in start..=end {
        let (k, mk) = if is_upper { (HALF_FFT - idx, idx) } else { (idx, HALF_FFT - idx) };
        let ar = *fft_re.add(k);
        let ai = *fft_im.add(k);
        let br = *fft_re.add(mk);
        let bi = *fft_im.add(mk);
        let er = ar + br;
        let ei = ai - bi;
        let or = ai + bi;
        let oi = br - ar;
        let wr = *cos_tbl.add(k);
        let wi = -*cos_tbl.add(QUARTER_FFT - k);
        let tr = wr * or - wi * oi;
        let ti = wr * oi + wi * or;
        let (xr, xi) = if is_upper { (er - tr, ti - ei) } else { (er + tr, ei + ti) };
        let pwr = xr * xr + xi * xi;
        let db = if pwr <= 4e-24 { -150.0 } else { power_to_db_pos(pwr, unpack_norm_db).max(-150.0) };
        *fft_mag.add(idx) = db;
        if upd_noise {
            let cur = *noise_floor.add(idx);
            let a = if db > cur { n_att } else { n_rel };
            *noise_floor.add(idx) = cur + a * (db - cur);
        }
    }
}

#[inline(never)]
fn unpack_fft_range(lo: usize, hi: usize, norm_db: f32, n_att: f32, n_rel: f32, upd_noise: bool) {
    unsafe {
        let fft_re = (&raw const MEM.fft_re).cast::<f32>();
        let fft_im = (&raw const MEM.fft_im).cast::<f32>();
        let cos_tbl = (&raw const MEM.cos_tbl).cast::<f32>();
        let fft_mag = (&raw mut MEM.fft_mag).cast::<f32>();
        let noise_floor = (&raw mut MEM.noise_floor).cast::<f32>();
        let quarter = HALF_FFT >> 1;
        let unpack_norm_db = norm_db - 6.02059991 + LOG10_C0; // absorbs 0.5* factors + minimax c0
        let low_end = hi.min(quarter - 1);
        if lo <= low_end {
            #[cfg(target_feature = "simd128")]
            let mut k_cur = lo;
            #[cfg(target_feature = "simd128")]
            {
                use core::arch::wasm32::{
                    f32x4_add, f32x4_convert_i32x4, f32x4_gt, f32x4_le, f32x4_max, f32x4_mul,
                    f32x4_neg, f32x4_splat, f32x4_sub, i32x4_shuffle, i32x4_splat, i32x4_sub,
                    u32x4_shr, v128_and, v128_bitselect, v128_load, v128_or, v128_store,
                };
                let v_floor = f32x4_splat(-150.0);
                let v_pwr_min = f32x4_splat(4e-24);
                let v_1p5 = f32x4_splat(1.5);
                let v_log2_10 = f32x4_splat(3.01029995);
                let v_c1 = f32x4_splat(LOG10_C1);
                let v_c2 = f32x4_splat(LOG10_C2);
                let v_c3 = f32x4_splat(LOG10_C3);
                let v_c4 = f32x4_splat(LOG10_C4);
                let v_c5 = f32x4_splat(LOG10_C5);
                let v_norm = f32x4_splat(unpack_norm_db);
                let v_mant_mask = i32x4_splat(0x007F_FFFFu32 as i32);
                let v_one_bits = i32x4_splat(0x3F80_0000u32 as i32);
                let v_exp_bias = i32x4_splat(127);
                let v_exp_mask = i32x4_splat(0xFF);
                let v_n_att = f32x4_splat(n_att);
                let v_n_rel = f32x4_splat(n_rel);

                while k_cur + 3 <= low_end {
                    let mk_base = HALF_FFT - k_cur - 3;
                    let qk_base = QUARTER_FFT - k_cur - 3;
                    let ar = v128_load(fft_re.add(k_cur).cast());
                    let ai = v128_load(fft_im.add(k_cur).cast());
                    let br_raw = v128_load(fft_re.add(mk_base).cast());
                    let bi_raw = v128_load(fft_im.add(mk_base).cast());
                    let br = i32x4_shuffle::<3, 2, 1, 0>(br_raw, br_raw);
                    let bi = i32x4_shuffle::<3, 2, 1, 0>(bi_raw, bi_raw);
                    let er = f32x4_add(ar, br);
                    let ei = f32x4_sub(ai, bi);
                    let or = f32x4_add(ai, bi);
                    let oi = f32x4_sub(br, ar);
                    let wr = v128_load(cos_tbl.add(k_cur).cast());
                    let wi_raw = v128_load(cos_tbl.add(qk_base).cast());
                    let wi = f32x4_neg(i32x4_shuffle::<3, 2, 1, 0>(wi_raw, wi_raw));
                    let tr = f32x4_sub(f32x4_mul(wr, or), f32x4_mul(wi, oi));
                    let ti = f32x4_add(f32x4_mul(wr, oi), f32x4_mul(wi, or));
                    let xkr = f32x4_add(er, tr);
                    let xki = f32x4_add(ei, ti);
                    let pwr = f32x4_add(f32x4_mul(xkr, xkr), f32x4_mul(xki, xki));
                    let exp_i = i32x4_sub(v128_and(u32x4_shr(pwr, 23), v_exp_mask), v_exp_bias);
                    let m = v128_or(v128_and(pwr, v_mant_mask), v_one_bits);
                    let u = f32x4_sub(m, v_1p5);
                    let mut poly = f32x4_add(f32x4_mul(u, v_c5), v_c4);
                    poly = f32x4_add(f32x4_mul(u, poly), v_c3);
                    poly = f32x4_add(f32x4_mul(u, poly), v_c2);
                    poly = f32x4_add(f32x4_mul(u, poly), v_c1);
                    poly = f32x4_mul(u, poly);
                    let db_raw = f32x4_add(
                        f32x4_add(f32x4_mul(f32x4_convert_i32x4(exp_i), v_log2_10), poly),
                        v_norm,
                    );
                    let db_clamped = f32x4_max(db_raw, v_floor);
                    let mask_low = f32x4_le(pwr, v_pwr_min);
                    let db_k = v128_bitselect(v_floor, db_clamped, mask_low);
                    v128_store(fft_mag.add(k_cur).cast(), db_k);
                    if upd_noise {
                        let cur_k = v128_load(noise_floor.add(k_cur).cast());
                        let ak = v128_bitselect(v_n_att, v_n_rel, f32x4_gt(db_k, cur_k));
                        let next_k = f32x4_add(cur_k, f32x4_mul(ak, f32x4_sub(db_k, cur_k)));
                        v128_store(noise_floor.add(k_cur).cast(), next_k);
                    }
                    k_cur += 4;
                }
            }
            #[cfg(target_feature = "simd128")]
            if k_cur <= low_end {
                unpack_fft_scalar_tail(k_cur, low_end, false, unpack_norm_db, n_att, n_rel, upd_noise);
            }
            #[cfg(not(target_feature = "simd128"))]
            let k_cur = lo;
            #[cfg(not(target_feature = "simd128"))]
            if upd_noise {
                let lo = k_cur;
                for k in lo..=low_end {
                    let mk = HALF_FFT - k;
                    let ar = *fft_re.add(k);
                    let ai = *fft_im.add(k);
                    let br = *fft_re.add(mk);
                    let bi = *fft_im.add(mk);
                    let er = ar + br;
                    let ei = ai - bi;
                    let or = ai + bi;
                    let oi = br - ar;
                    let wr = *cos_tbl.add(k);
                    let wi = -*cos_tbl.add(QUARTER_FFT - k);
                    let tr = wr * or - wi * oi;
                    let ti = wr * oi + wi * or;
                    let xkr = er + tr;
                    let xki = ei + ti;
                    let pwr_k = xkr * xkr + xki * xki;
                    let db_k = if pwr_k <= 4e-24 { -150.0 } else { (power_to_db_pos(pwr_k, unpack_norm_db)).max(-150.0) };
                    *fft_mag.add(k) = db_k;
                    let cur_k = *noise_floor.add(k);
                    let ak = if db_k > cur_k { n_att } else { n_rel };
                    *noise_floor.add(k) = cur_k + ak * (db_k - cur_k);
                }
            } else {
                let lo = k_cur;
                for k in lo..=low_end {
                    let mk = HALF_FFT - k;
                    let ar = *fft_re.add(k);
                    let ai = *fft_im.add(k);
                    let br = *fft_re.add(mk);
                    let bi = *fft_im.add(mk);
                    let er = ar + br;
                    let ei = ai - bi;
                    let or = ai + bi;
                    let oi = br - ar;
                    let wr = *cos_tbl.add(k);
                    let wi = -*cos_tbl.add(QUARTER_FFT - k);
                    let tr = wr * or - wi * oi;
                    let ti = wr * oi + wi * or;
                    let xkr = er + tr;
                    let xki = ei + ti;
                    let pwr_k = xkr * xkr + xki * xki;
                    let db_k = if pwr_k <= 4e-24 { -150.0 } else { (power_to_db_pos(pwr_k, unpack_norm_db)).max(-150.0) };
                    *fft_mag.add(k) = db_k;
                }
            }
        }
        if hi >= quarter {
            if lo <= quarter {
                let qr = *fft_re.add(quarter);
                let qi = *fft_im.add(quarter);
                let pwr_q = qr * qr + qi * qi;
                let db_q = if pwr_q <= 1e-24 { -150.0 } else { power_to_db_pos(pwr_q, norm_db + LOG10_C0).max(-150.0) };
                *fft_mag.add(quarter) = db_q;
                if upd_noise {
                    let cur_q = *noise_floor.add(quarter);
                    let aq = if db_q > cur_q { n_att } else { n_rel };
                    *noise_floor.add(quarter) = cur_q + aq * (db_q - cur_q);
                }
            }
            let hi_start = lo.max(quarter + 1);
            #[cfg(target_feature = "simd128")]
            let mut mk_cur = hi_start;
            #[cfg(target_feature = "simd128")]
            {
                use core::arch::wasm32::{
                    f32x4_add, f32x4_convert_i32x4, f32x4_gt, f32x4_le, f32x4_max, f32x4_mul,
                    f32x4_neg, f32x4_splat, f32x4_sub, i32x4_shuffle, i32x4_splat, i32x4_sub,
                    u32x4_shr, v128_and, v128_bitselect, v128_load, v128_or, v128_store,
                };
                let v_floor = f32x4_splat(-150.0);
                let v_pwr_min = f32x4_splat(4e-24);
                let v_1p5 = f32x4_splat(1.5);
                let v_log2_10 = f32x4_splat(3.01029995);
                let v_c1 = f32x4_splat(LOG10_C1);
                let v_c2 = f32x4_splat(LOG10_C2);
                let v_c3 = f32x4_splat(LOG10_C3);
                let v_c4 = f32x4_splat(LOG10_C4);
                let v_c5 = f32x4_splat(LOG10_C5);
                let v_norm = f32x4_splat(unpack_norm_db);
                let v_mant_mask = i32x4_splat(0x007F_FFFFu32 as i32);
                let v_one_bits = i32x4_splat(0x3F80_0000u32 as i32);
                let v_exp_bias = i32x4_splat(127);
                let v_exp_mask = i32x4_splat(0xFF);
                let v_n_att = f32x4_splat(n_att);
                let v_n_rel = f32x4_splat(n_rel);

                while mk_cur + 3 <= hi {
                    let k_base = HALF_FFT - mk_cur - 3;
                    let ar_raw = v128_load(fft_re.add(k_base).cast());
                    let ai_raw = v128_load(fft_im.add(k_base).cast());
                    let ar = i32x4_shuffle::<3, 2, 1, 0>(ar_raw, ar_raw);
                    let ai = i32x4_shuffle::<3, 2, 1, 0>(ai_raw, ai_raw);
                    let br = v128_load(fft_re.add(mk_cur).cast());
                    let bi = v128_load(fft_im.add(mk_cur).cast());
                    let er = f32x4_add(ar, br);
                    let ei = f32x4_sub(ai, bi);
                    let or = f32x4_add(ai, bi);
                    let oi = f32x4_sub(br, ar);
                    let wr_raw = v128_load(cos_tbl.add(k_base).cast());
                    let wr = i32x4_shuffle::<3, 2, 1, 0>(wr_raw, wr_raw);
                    // QUARTER_FFT - k == mk - QUARTER_FFT (contiguous forward!)
                    let wi = f32x4_neg(v128_load(cos_tbl.add(mk_cur - QUARTER_FFT).cast()));
                    let tr = f32x4_sub(f32x4_mul(wr, or), f32x4_mul(wi, oi));
                    let ti = f32x4_add(f32x4_mul(wr, oi), f32x4_mul(wi, or));
                    let xmr = f32x4_sub(er, tr);
                    let xmi = f32x4_sub(ti, ei);
                    let pwr = f32x4_add(f32x4_mul(xmr, xmr), f32x4_mul(xmi, xmi));
                    let exp_i = i32x4_sub(v128_and(u32x4_shr(pwr, 23), v_exp_mask), v_exp_bias);
                    let m = v128_or(v128_and(pwr, v_mant_mask), v_one_bits);
                    let u = f32x4_sub(m, v_1p5);
                    let mut poly = f32x4_add(f32x4_mul(u, v_c5), v_c4);
                    poly = f32x4_add(f32x4_mul(u, poly), v_c3);
                    poly = f32x4_add(f32x4_mul(u, poly), v_c2);
                    poly = f32x4_add(f32x4_mul(u, poly), v_c1);
                    poly = f32x4_mul(u, poly);
                    let db_raw = f32x4_add(
                        f32x4_add(f32x4_mul(f32x4_convert_i32x4(exp_i), v_log2_10), poly),
                        v_norm,
                    );
                    let db_clamped = f32x4_max(db_raw, v_floor);
                    let db_m = v128_bitselect(v_floor, db_clamped, f32x4_le(pwr, v_pwr_min));
                    v128_store(fft_mag.add(mk_cur).cast(), db_m);
                    if upd_noise {
                        let cur_m = v128_load(noise_floor.add(mk_cur).cast());
                        let am = v128_bitselect(v_n_att, v_n_rel, f32x4_gt(db_m, cur_m));
                        let next_m = f32x4_add(cur_m, f32x4_mul(am, f32x4_sub(db_m, cur_m)));
                        v128_store(noise_floor.add(mk_cur).cast(), next_m);
                    }
                    mk_cur += 4;
                }
            }
            #[cfg(target_feature = "simd128")]
            if mk_cur <= hi {
                unpack_fft_scalar_tail(mk_cur, hi, true, unpack_norm_db, n_att, n_rel, upd_noise);
            }
            #[cfg(not(target_feature = "simd128"))]
            let mk_cur = hi_start;
            #[cfg(not(target_feature = "simd128"))]
            if upd_noise {
                let hi_start = mk_cur;
                for mk in hi_start..=hi {
                    let k = HALF_FFT - mk;
                    let ar = *fft_re.add(k);
                    let ai = *fft_im.add(k);
                    let br = *fft_re.add(mk);
                    let bi = *fft_im.add(mk);
                    let er = ar + br;
                    let ei = ai - bi;
                    let or = ai + bi;
                    let oi = br - ar;
                    let wr = *cos_tbl.add(k);
                    let wi = -*cos_tbl.add(QUARTER_FFT - k);
                    let tr = wr * or - wi * oi;
                    let ti = wr * oi + wi * or;
                    let xmr = er - tr;
                    let xmi = ti - ei;
                    let pwr_m = xmr * xmr + xmi * xmi;
                    let db_m = if pwr_m <= 4e-24 { -150.0 } else { (power_to_db_pos(pwr_m, unpack_norm_db)).max(-150.0) };
                    *fft_mag.add(mk) = db_m;
                    let cur_m = *noise_floor.add(mk);
                    let am = if db_m > cur_m { n_att } else { n_rel };
                    *noise_floor.add(mk) = cur_m + am * (db_m - cur_m);
                }
            } else {
                let hi_start = mk_cur;
                for mk in hi_start..=hi {
                    let k = HALF_FFT - mk;
                    let ar = *fft_re.add(k);
                    let ai = *fft_im.add(k);
                    let br = *fft_re.add(mk);
                    let bi = *fft_im.add(mk);
                    let er = ar + br;
                    let ei = ai - bi;
                    let or = ai + bi;
                    let oi = br - ar;
                    let wr = *cos_tbl.add(k);
                    let wi = -*cos_tbl.add(QUARTER_FFT - k);
                    let tr = wr * or - wi * oi;
                    let ti = wr * oi + wi * or;
                    let xmr = er - tr;
                    let xmi = ti - ei;
                    let pwr_m = xmr * xmr + xmi * xmi;
                    let db_m = if pwr_m <= 4e-24 { -150.0 } else { (power_to_db_pos(pwr_m, unpack_norm_db)).max(-150.0) };
                    *fft_mag.add(mk) = db_m;
                }
            }
        }
    }
}


#[inline(never)]
fn refine_peak_bin(k: usize) -> f32 {
    unsafe {
        if k == 0 || k + 1 >= HALF_FFT { return k as f32; }
        let y0 = MEM.fft_mag[k - 1];
        let y1 = MEM.fft_mag[k];
        let y2 = MEM.fft_mag[k + 1];
        // On a full 32768-pt Hann window, adjacent linear magnitudes satisfy the exact
        // closed-form identity (Grandke): a_{+-1}/a_0 = (1 +- d)/(2 -+ d) -> 0.000 bin bias.
        // Fall back to parabolic dB during onset-shortened zero-padded windows.
        if CFG.active_len >= FFT_SIZE && y1 > -140.0 && y0 > -145.0 && y2 > -145.0 {
            let a0 = 1.0f32;
            let am = exp2_f32((y0 - y1) * 0.1660964); // 10^((y0 - y1)/20)
            let ap = exp2_f32((y2 - y1) * 0.1660964);
            let dr = (2.0 * ap - a0) / (a0 + ap);
            let dl = -(2.0 * am - a0) / (a0 + am);
            let delta = (ap * dr + am * dl) / (ap + am + 1e-12);
            let clamped = if delta < -0.5 { -0.5 } else if delta > 0.5 { 0.5 } else { delta };
            return (k as f32) + clamped;
        }
        let denom = y0 - 2.0 * y1 + y2;
        if denom.abs() < 1e-6 { return k as f32; }
        let delta = 0.5 * (y0 - y2) / denom;
        let clamped = if delta < -0.5 { -0.5 } else if delta > 0.5 { 0.5 } else { delta };
        (k as f32) + clamped
    }
}


#[inline(never)]
fn local_prominence(k: usize) -> f32 {
    unsafe {
        let db = MEM.fft_mag[k];
        if k >= 11 && k + 10 <= HALF_FFT - 2 {
            let p = (&raw const MEM.fft_mag).cast::<f32>();
            let sum = (*p.add(k - 10) + *p.add(k - 9) + *p.add(k - 8) + *p.add(k - 7)
                + *p.add(k - 6) + *p.add(k - 5) + *p.add(k - 4))
                + (*p.add(k + 4) + *p.add(k + 5) + *p.add(k + 6) + *p.add(k + 7)
                + *p.add(k + 8) + *p.add(k + 9) + *p.add(k + 10));
            return db - sum * (1.0 / 14.0);
        }
        let lo1 = k.saturating_sub(10).max(1);
        let lo2 = k.saturating_sub(4).max(1);
        let hi1 = (k + 4).min(HALF_FFT - 2);
        let hi2 = (k + 10).min(HALF_FFT - 2);
        let mut sum = 0.0f32;
        for i in lo1..=lo2 { sum += MEM.fft_mag[i]; }
        for i in hi1..=hi2 { sum += MEM.fft_mag[i]; }
        let cnt = ((lo2 - lo1 + 1) + (hi2 - hi1 + 1)) as f32;
        if cnt > 0.0 { db - (sum / cnt) } else { 0.0 }
    }
}


#[inline(always)]
fn est_piano_b(freq: f32) -> f32 {
    if freq < 45.0 { 0.00035 }
    else if freq < 110.0 { 0.00012 }
    else if freq < 440.0 { 0.00022 }
    else if freq < 1200.0 { 0.0009 }
    else { 0.0035 }
}


#[inline(never)]
fn reset_no_lock() -> i32 {
    unsafe {
        if CFG.freeze_enabled && MEM.stats[7].to_bits() >= 2 {
            return MEM.stats[7].to_bits() as i32;
        }
        MEM.stats[0] = 0.0;
        MEM.stats[1] = 0.0;
        MEM.stats[2] = 0.0;
        MEM.stats[3] = f32::from_bits(0u32);
        MEM.stats[4] = 0.0;
        MEM.stats[5] = 0.0;
        MEM.stats[6] = f32::from_bits(CFG.startup_frames as u32);
        MEM.stats[7] = f32::from_bits(0u32);
        MEM.stats[11] = 0.0;
        CFG.lock_frames = 0;
        0
    }
}

#[inline(never)]
unsafe fn eval_template_candidate(
    m: usize,
    f_et: f32,
    b_try: f32,
    max_n: usize,
    peak_freq: f32,
    peak_db: f32,
    min_bin: usize,
    bin_hz: f32,
    bass_snr_min: f32,
) -> f32 {
    let mut explains_peak = false;
    for n_p in 1..=20 {
        let nf = n_p as f32;
        let fp = nf * f_et * sqrt_f32(1.0 + b_try * nf * nf);
        if (fp - peak_freq).abs() <= peak_freq * 0.045 {
            explains_peak = true;
            break;
        }
        if fp > peak_freq * 1.15 { break; }
    }
    if !explains_peak { return -1e9; }

    let mut score = 0.0f32;
    let mut matched = 0i32;
    let mut odd_e = 0.0f32;
    let mut even_e = 0.0f32;
    let mut has_f1 = false;
    let mut has_low_strong = false;
    let mut has_bass_low = false;
    let mut odd_low = 0i32;

    let max_fn = if m >= 84 { 10500.0 } else { 4600.0 };
    let inv_bin_hz = 1.0 / bin_hz;
    let max_sr = ((f_et * 0.40) * inv_bin_hz) as usize;
    let max_sr_clamped = max_sr.max(2);

    for n_i in 1..=max_n {
        let n = n_i as f32;
        let fn_est = n * f_et * sqrt_f32(1.0 + b_try * n * n);
        if fn_est > max_fn { break; }
        let exp_bin = (fn_est * inv_bin_hz) as usize;
        if exp_bin < min_bin || exp_bin >= HALF_FFT - 3 { continue; }
        let sr = (((exp_bin as f32) * 0.036) as usize).max(2).min(max_sr_clamped).min(16);
        let lo = exp_bin.saturating_sub(sr).max(1);
        let hi = (exp_bin + sr).min(HALF_FFT - 2);
        let mut bk = lo;
        let mut bdb = -150.0f32;
        for kk in lo..=hi {
            if MEM.fft_mag[kk] > bdb { bdb = MEM.fft_mag[kk]; bk = kk; }
        }
        let p_prom = local_prominence(bk);
        let p_snr = bdb - MEM.noise_floor[bk];
        let sub_cand_mid = m > 48 && peak_freq > f_et * 1.8 && fn_est < peak_freq * 0.90;
        let sub_cand_bass = m <= 36 && peak_freq > 200.0;
        let rel_floor = if sub_cand_mid {
            peak_db - 20.0
        } else if m <= 48 && peak_freq > 400.0 {
            peak_db - 22.0
        } else if sub_cand_bass {
            peak_db - 26.0
        } else {
            peak_db - 36.0
        };
        let min_p_prom = if sub_cand_mid {
            8.0
        } else if m <= 48 && peak_freq > 400.0 {
            7.5
        } else if sub_cand_bass {
            6.0
        } else {
            4.5
        };
        if p_prom >= min_p_prom && p_snr >= bass_snr_min && bdb > rel_floor {
            matched += 1;
            if n_i == 1 && bdb > peak_db - 14.0 { has_f1 = true; }
            if (n_i == 2 || n_i == 3) && bdb > peak_db - 26.0 && p_prom >= 6.0 { has_low_strong = true; }
            if n_i <= 4 && bdb > peak_db - 22.0 && p_prom >= 5.5 { has_bass_low = true; }
            if n_i == 3 || n_i == 5 || n_i == 7 { odd_low += 1; }
            let rel_db = (bdb - (peak_db - 38.0)).max(0.0);
            if (n_i & 1) == 1 { odd_e += rel_db; } else { even_e += rel_db; }
            let w = if n_i == 1 { 1.25 } else { 1.0 };
            score += w * (rel_db + 0.45 * p_prom);
        } else {
            if m >= 65 && (n_i == 3 || n_i == 4) {
                score -= 6.0;
            } else if m > 36 && n_i <= 4 {
                score -= 24.0;
            } else if m <= 36 && n_i >= 3 && n_i <= 9 {
                score -= 14.0;
            } else if n_i >= 2 && n_i <= 6 {
                score -= 12.0;
            }
        }
    }

    if m <= 36 {
        let min_m = if peak_freq > 400.0 { 9 } else if peak_freq > 200.0 { 7 } else { 4 };
        let min_odd = if peak_freq > 200.0 { 2 } else { 1 };
        let min_odd_ratio = if peak_freq > f_et * 1.8 { 0.55 } else { 0.25 };
        if matched < min_m || odd_low < min_odd || odd_e < min_odd_ratio * even_e { return -1e9; }
        if peak_freq > f_et * 1.8 && !has_f1 && !has_bass_low { return -1e9; }
    } else {
        if !has_f1 && (matched < 4 || !has_low_strong) { return -1e9; }
        if !has_f1 && odd_e < 0.55 * even_e { return -1e9; }
        if peak_freq > f_et * 1.8 && odd_e < 0.55 * even_e { return -1e9; }
    }

    score + 0.25 * (m as f32)
}

#[no_mangle]
pub extern "C" fn process_audio(ring_head: i32) -> i32 {
    unsafe {
        if !CFG.initialized { init(); }
        prepare_frame(ring_head);
        // Silence-gate fast path: skip FFT, unpack, and peak scan on dead silence (< -100 dBFS).
        if LAST_FRAME_MAX_ABS < 1.0e-5 {
            CFG.startup_frames += 1;
            return reset_no_lock();
        }
        perform_fft();


        CFG.startup_frames += 1;


        let bin_hz = CFG.sample_rate / (FFT_SIZE as f32);
        let min_bin = (24.0 / bin_hz) as usize;
        let max_bin = ((4700.0 / bin_hz) as usize).min(HALF_FFT - 2);


        // 1. Collect top 8 global tonal peaks + top 2 mid (250..1200 Hz) + top 2 high (>1200 Hz) peaks
        //    so 1/f^2 brown room rumble (<150 Hz) can never starve midrange or treble strings out of the pool.
        const TOP_K: usize = 12;
        const GLOBAL_K: usize = 8;
        let mut top_bins = [0usize; TOP_K];
        let mut top_dbs = [-150.0f32; TOP_K];
        let mut top_snrs = [0.0f32; TOP_K];
        let mut top_scores = [-999.0f32; TOP_K];
        let mut top_cnt = 0usize;


        let mut mid_bins = [0usize; 2];
        let mut mid_dbs = [-150.0f32; 2];
        let mut mid_snrs = [0.0f32; 2];
        let mut mid_scores = [-999.0f32; 2];
        let mut mid_cnt = 0usize;


        let mut hi_bins = [0usize; 2];
        let mut hi_dbs = [-150.0f32; 2];
        let mut hi_snrs = [0.0f32; 2];
        let mut hi_scores = [-999.0f32; 2];
        let mut hi_cnt = 0usize;


        let prom_scale = if CFG.prominence_db > 0.0 {
            (CFG.prominence_db / 12.0).clamp(0.4, 2.5)
        } else {
            1.0
        };
        let bass_snr_min = if CFG.bass_snr_db > 0.0 {
            CFG.bass_snr_db.clamp(4.0, 40.0)
        } else {
            10.0
        };


        let mag_ptr = (&raw const MEM.fft_mag).cast::<f32>();
        for k in min_bin..max_bin {
            let db = *mag_ptr.add(k);
            if db <= -114.0 || db < *mag_ptr.add(k - 1) || db < *mag_ptr.add(k + 1) { continue; }
            let freq = (k as f32) * bin_hz;
            // Adaptive floor for quiet upper-treble strings (> 2000 Hz) down to -114 dB
            // when strongly prominent above local neighborhood & noise floor.
            let floor_db = if freq > 2000.0 { -114.0 } else if freq >= 1000.0 { -84.0 } else if freq >= 250.0 { -82.0 } else { -72.0 };
            if db > floor_db {
                let prom = local_prominence(k);
                let snr = db - MEM.noise_floor[k];
                let base_prom: f32 = if freq > 2000.0 { 6.5 } else if freq < 90.0 { 8.5 } else { 5.0 };
                let mut min_prom: f32 = base_prom * prom_scale;
                let mut min_snr: f32 = 8.0;
                if freq > 2000.0 && db < -92.0 {
                    min_prom = min_prom.max(11.0 * prom_scale);
                    min_snr = 12.0;
                } else if freq > 2000.0 && db < -82.0 {
                    min_prom = min_prom.max(12.0 * prom_scale);
                } else if freq >= 1000.0 && freq <= 2000.0 && db < -72.0 {
                    min_prom = min_prom.max(18.0 * prom_scale);
                } else if freq >= 250.0 && freq < 1000.0 && db < -72.0 {
                    min_prom = min_prom.max(14.0 * prom_scale);
                } else if freq < 250.0 && db < -66.0 {
                    min_prom = min_prom.max(13.0 * prom_scale);
                }
                if prom >= min_prom && snr >= min_snr {
                    let treble_boost = if freq > 1800.0 {
                        (CFG.treble_comp * 64.0 * log2_sym(freq / 1800.0)).min(18.0)
                    } else {
                        0.0
                    };
                    let score = db + 0.85 * prom.min(28.0) + treble_boost;
                    let mut dup = false;
                    for j in 0..top_cnt {
                        let diff = if k > top_bins[j] { k - top_bins[j] } else { top_bins[j] - k };
                        if diff <= 4 {
                            dup = true;
                            if score > top_scores[j] {
                                top_bins[j] = k; top_dbs[j] = db; top_snrs[j] = snr; top_scores[j] = score;
                            }
                            break;
                        }
                    }
                    if !dup {
                        if top_cnt < GLOBAL_K {
                            top_bins[top_cnt] = k; top_dbs[top_cnt] = db; top_snrs[top_cnt] = snr; top_scores[top_cnt] = score;
                            top_cnt += 1;
                        } else {
                            let mut min_j = 0usize;
                            for j in 1..GLOBAL_K { if top_scores[j] < top_scores[min_j] { min_j = j; } }
                            if score > top_scores[min_j] {
                                top_bins[min_j] = k; top_dbs[min_j] = db; top_snrs[min_j] = snr; top_scores[min_j] = score;
                            }
                        }
                    }
                    if freq >= 250.0 && freq <= 1200.0 {
                        let mut mdup = false;
                        for j in 0..mid_cnt {
                            let diff = if k > mid_bins[j] { k - mid_bins[j] } else { mid_bins[j] - k };
                            if diff <= 4 {
                                mdup = true;
                                if score > mid_scores[j] {
                                    mid_bins[j] = k; mid_dbs[j] = db; mid_snrs[j] = snr; mid_scores[j] = score;
                                }
                                break;
                            }
                        }
                        if !mdup {
                            if mid_cnt < 2 {
                                mid_bins[mid_cnt] = k; mid_dbs[mid_cnt] = db; mid_snrs[mid_cnt] = snr; mid_scores[mid_cnt] = score;
                                mid_cnt += 1;
                            } else {
                                let min_m = if mid_scores[1] < mid_scores[0] { 1 } else { 0 };
                                if score > mid_scores[min_m] {
                                    mid_bins[min_m] = k; mid_dbs[min_m] = db; mid_snrs[min_m] = snr; mid_scores[min_m] = score;
                                }
                            }
                        }
                    } else if freq > 1200.0 {
                        let mut hdup = false;
                        for j in 0..hi_cnt {
                            let diff = if k > hi_bins[j] { k - hi_bins[j] } else { hi_bins[j] - k };
                            if diff <= 4 {
                                hdup = true;
                                if score > hi_scores[j] {
                                    hi_bins[j] = k; hi_dbs[j] = db; hi_snrs[j] = snr; hi_scores[j] = score;
                                }
                                break;
                            }
                        }
                        if !hdup {
                            if hi_cnt < 2 {
                                hi_bins[hi_cnt] = k; hi_dbs[hi_cnt] = db; hi_snrs[hi_cnt] = snr; hi_scores[hi_cnt] = score;
                                hi_cnt += 1;
                            } else {
                                let min_h = if hi_scores[1] < hi_scores[0] { 1 } else { 0 };
                                if score > hi_scores[min_h] {
                                    hi_bins[min_h] = k; hi_dbs[min_h] = db; hi_snrs[min_h] = snr; hi_scores[min_h] = score;
                                }
                            }
                        }
                    }
                }
            }
        }


        // Merge preserved mid-register and high-register peaks into top_bins if not already present
        for m_idx in 0..mid_cnt {
            let mk = mid_bins[m_idx];
            let mut present = false;
            for j in 0..top_cnt {
                let diff = if mk > top_bins[j] { mk - top_bins[j] } else { top_bins[j] - mk };
                if diff <= 4 { present = true; break; }
            }
            if !present && top_cnt < TOP_K {
                top_bins[top_cnt] = mk;
                top_dbs[top_cnt] = mid_dbs[m_idx];
                top_snrs[top_cnt] = mid_snrs[m_idx];
                top_scores[top_cnt] = mid_scores[m_idx];
                top_cnt += 1;
            }
        }
        for h in 0..hi_cnt {
            let hk = hi_bins[h];
            let mut present = false;
            for j in 0..top_cnt {
                let diff = if hk > top_bins[j] { hk - top_bins[j] } else { top_bins[j] - hk };
                if diff <= 4 { present = true; break; }
            }
            if !present && top_cnt < TOP_K {
                top_bins[top_cnt] = hk;
                top_dbs[top_cnt] = hi_dbs[h];
                top_snrs[top_cnt] = hi_snrs[h];
                top_scores[top_cnt] = hi_scores[h];
                top_cnt += 1;
            }
        }


        if top_cnt == 0 {
            return reset_no_lock();
        }


        // Select primary (highest-scoring) peak, BUT prefer a real >= 90 Hz tonal peak over a
        // 50/60 Hz AC mains hum line if it is within 6 dB (fixes C5 + 60/120 Hz hum and Vel01 rumble!)
        let mut best_p = 0usize;
        for j in 1..top_cnt {
            if top_scores[j] > top_scores[best_p] { best_p = j; }
        }
        let p0_freq = (top_bins[best_p] as f32) * bin_hz;
        let is_ac_hum = (p0_freq > 58.8 && p0_freq < 61.2) || (p0_freq > 48.8 && p0_freq < 51.2);
        let is_sub_rumble = p0_freq < 52.0;
        let is_low_thump = p0_freq >= 52.0 && p0_freq < 125.0 && !is_ac_hum;
        if is_ac_hum || is_sub_rumble || is_low_thump {
            // Check whether a low-frequency peak (< 125 Hz) actually has a coherent bass piano harmonic comb
            let mut sub_harm_hits = 0i32;
            let mut sharp_upper_hits = 0i32;
            let mut strong_upper_sub = false;
            if is_sub_rumble || is_low_thump {
                let b_sub = est_piano_b(p0_freq);
                let max_h = if is_sub_rumble { 10 } else { 5 };
                for n_h in 2..=max_h {
                    let nf = n_h as f32;
                    let fh = p0_freq * nf * sqrt_f32(1.0 + b_sub * nf * nf);
                    let cb = (fh / bin_hz) as usize;
                    let tol = if is_sub_rumble && n_h >= 4 { 3 } else { 4 };
                    let lo = cb.saturating_sub(tol).max(min_bin);
                    let hi = (cb + tol).min(HALF_FFT - 2);
                    for kk in lo..=hi {
                        let mdb = MEM.fft_mag[kk];
                        let pr = local_prominence(kk);
                        if mdb > top_dbs[best_p] - 18.0 && pr >= 6.5 {
                            if n_h <= 6 { sub_harm_hits += 1; }
                            if n_h >= 4 && pr >= 9.0 { sharp_upper_hits += 1; }
                            if n_h >= 3 && mdb > top_dbs[best_p] - 10.0 && pr >= 8.0 { strong_upper_sub = true; }
                            break;
                        }
                    }
                }
            }
            // Real sub-52 Hz piano strings radiate strong upper partials (n>=3 within 10 dB of f1, plus
            // >=2 sharp n=4..10 lines), whereas 1/f^2 brown noise & HVAC rumble drop >10 dB by n>=3.
            let unharmonic_rumble = is_sub_rumble && (sub_harm_hits < 2 || sharp_upper_hits < 2 || !strong_upper_sub);
            let unharmonic_thump = is_low_thump && sub_harm_hits == 0;
            let mut alt_p = best_p;
            let mut alt_score = -999.0f32;
            let max_drop = if unharmonic_rumble || unharmonic_thump { 65.0 } else if is_ac_hum { 58.0 } else { 14.0 };
            for j in 0..top_cnt {
                if j == best_p { continue; }
                let fj = (top_bins[j] as f32) * bin_hz;
                let is_hum_2x = (fj > 97.5 && fj < 102.5) || (fj > 117.5 && fj < 122.5);
                let prom_j = local_prominence(top_bins[j]);
                let strong_enough = if is_low_thump {
                    unharmonic_thump && fj > 250.0 && prom_j >= 14.0
                } else if is_ac_hum {
                    prom_j >= if top_dbs[j] < top_dbs[best_p] - 40.0 { 11.0 } else { 7.5 }
                } else if top_dbs[j] > top_dbs[best_p] - 14.0 {
                    true
                } else {
                    unharmonic_rumble && fj > 250.0 && prom_j >= if top_dbs[j] < top_dbs[best_p] - 45.0 { 11.0 } else { 8.0 }
                };
                if fj > 135.0 && !is_hum_2x && strong_enough && top_dbs[j] > top_dbs[best_p] - max_drop && top_scores[j] > alt_score {
                    alt_score = top_scores[j];
                    alt_p = j;
                }
            }
            if alt_p != best_p {
                best_p = alt_p;
            }
        }


        // Guard against treble_boost promoting a bright upper partial (n=2..8) above a
        // louder lower-register fundamental/partial of the same note (e.g. B4 n=7, A5 n=4, G#6 n=2).
        // Require either a strictly louder n=2 sub-fundamental, or a harmonic comb (n<=8, >=2
        // supporting lower-register partials) so lone room modes can never steal a real treble note.
        {
            let p_freq = (top_bins[best_p] as f32) * bin_hz;
            if p_freq > 1800.0 {
                let mut anchor_p = best_p;
                let mut anchor_db = top_dbs[best_p];
                for j in 0..top_cnt {
                    if j == best_p { continue; }
                    let fj = (top_bins[j] as f32) * bin_hz;
                    if fj < 350.0 || fj >= p_freq * 0.65 { continue; }
                    if top_dbs[j] <= anchor_db { continue; }
                    let ratio = p_freq / fj;
                    let n_near = (ratio + 0.5) as i32;
                    if n_near < 2 || n_near > 8 { continue; }
                    if (ratio - (n_near as f32)).abs() > (n_near as f32) * 0.032 { continue; }
                    let mut comb_ok = n_near == 2 && top_dbs[j] > top_dbs[best_p] + 1.5;
                    if !comb_ok {
                        let mut support = 0i32;
                        for q in 0..top_cnt {
                            if q == j || q == best_p { continue; }
                            let fq = (top_bins[q] as f32) * bin_hz;
                            if fq <= fj * 1.15 || fq >= p_freq * 0.92 { continue; }
                            let rq = fq / fj;
                            let nq = (rq + 0.5) as i32;
                            if nq >= 2 && nq <= 7 && (rq - (nq as f32)).abs() <= (nq as f32) * 0.035 {
                                support += 1;
                            }
                        }
                        comb_ok = support >= 1;
                    }
                    if comb_ok {
                        anchor_db = top_dbs[j];
                        anchor_p = j;
                    }
                }
                best_p = anchor_p;
            }
        }


        let peak_bin = top_bins[best_p];
        let peak_db = top_dbs[best_p];
        let peak_snr = top_snrs[best_p];
        let peak_freq = refine_peak_bin(peak_bin) * bin_hz;


        // Pure 50/60 Hz AC mains hum gate: both 50.0 Hz (between G1=49.0 and G#1=51.9) and
        // 60.0 Hz (between A#1=58.3 and B1=61.7) fall in dead zones between piano keys.
        // Reject if peak is within ±1.2 Hz of 50/60 Hz and lacks odd piano harmonics (n=3, 5).
        let is_exact_mains = (peak_freq > 48.8 && peak_freq < 51.2) || (peak_freq > 58.8 && peak_freq < 61.2);
        if is_exact_mains {
            let mut has_odd_piano = false;
            for mult in [3.0f32, 5.0f32] {
                let fk = ((peak_freq * mult) / bin_hz) as usize;
                let lo = fk.saturating_sub(4).max(min_bin);
                let hi = (fk + 4).min(HALF_FFT - 2);
                for kk in lo..=hi {
                    if MEM.fft_mag[kk] > peak_db - 22.0 && local_prominence(kk) >= 6.0 {
                        has_odd_piano = true;
                        break;
                    }
                }
                if has_odd_piano { break; }
            }
            if !has_odd_piano {
                return reset_no_lock();
            }
        }


        // Unharmonic / soundboard-impossible sub-52 Hz room/mechanical rumble gate:
        // Piano soundboards cannot radiate 27.5..51.9 Hz fundamentals +10 dB louder than all
        // upper partials (n=2..8), whereas pure test sines have very high local prominence (>40 dB).
        // Reject low-prominence (<26 dB) sub-52 Hz peaks lacking strong upper piano partials.
        if peak_freq < 52.0 && !is_exact_mains {
            let mut bass_harm = 0i32;
            let mut sharp_upper = 0i32;
            let mut strong_upper = false;
            let b_sub = est_piano_b(peak_freq);
            for n_h in 2..=10 {
                let nf = n_h as f32;
                let fh = peak_freq * nf * sqrt_f32(1.0 + b_sub * nf * nf);
                let cb = (fh / bin_hz) as usize;
                let tol = if n_h >= 4 { 3 } else { 4 };
                let lo = cb.saturating_sub(tol).max(min_bin);
                let hi = (cb + tol).min(HALF_FFT - 2);
                for kk in lo..=hi {
                    let mdb = MEM.fft_mag[kk];
                    let pr = local_prominence(kk);
                    if mdb > peak_db - 22.0 && pr >= 6.0 {
                        if n_h <= 8 { bass_harm += 1; }
                        if n_h >= 4 && pr >= 9.0 { sharp_upper += 1; }
                        if n_h >= 3 && mdb > peak_db - 10.0 && pr >= 8.0 { strong_upper = true; }
                        break;
                    }
                }
            }
            if (bass_harm < 2 || !strong_upper || sharp_upper < 2) && local_prominence(peak_bin) < 26.0 {
                return reset_no_lock();
            }
        }


        // 2. Determine fundamental estimate (f0_refined) & best B prior
        let mut f0_refined = peak_freq;
        let mut best_b_prior = est_piano_b(peak_freq);


        // High-treble 2nd-harmonic guard (e.g. G6 where 2*f0 = 3177 Hz beats 1568 Hz)
        if peak_freq >= 1400.0 && peak_freq <= 3280.0 {
            let half_rough = peak_freq * 0.5;
            let b_half = est_piano_b(half_rough);
            let f_sub_est = peak_freq / (2.0 * sqrt_f32(1.0 + 4.0 * b_half));
            let cb = (f_sub_est / bin_hz) as usize;
            let sr = (((cb as f32) * 0.03) as usize).max(3).min(12);
            let lo = cb.saturating_sub(sr).max(min_bin);
            let hi = (cb + sr).min(HALF_FFT - 2);
            let mut bk = lo;
            let mut bdb = -150.0f32;
            for kk in lo..=hi {
                if MEM.fft_mag[kk] > bdb { bdb = MEM.fft_mag[kk]; bk = kk; }
            }
            if bdb > -78.0 && bdb > peak_db - 11.0 && local_prominence(bk) >= 7.5 {
                f0_refined = refine_peak_bin(bk) * bin_hz;
                best_b_prior = b_half;
            } else if peak_freq >= 1400.0 && peak_freq <= 1850.0 {
                let third_rough = peak_freq / 3.0;
                let b_third = est_piano_b(third_rough);
                let f_sub3 = peak_freq / (3.0 * sqrt_f32(1.0 + 9.0 * b_third));
                let cb3 = (f_sub3 / bin_hz) as usize;
                let sr3 = (((cb3 as f32) * 0.03) as usize).max(3).min(12);
                let lo3 = cb3.saturating_sub(sr3).max(min_bin);
                let hi3 = (cb3 + sr3).min(HALF_FFT - 2);
                let mut bk3 = lo3;
                let mut bdb3 = -150.0f32;
                for kk in lo3..=hi3 {
                    if MEM.fft_mag[kk] > bdb3 { bdb3 = MEM.fft_mag[kk]; bk3 = kk; }
                }
                if bdb3 > peak_db - 16.0 && local_prominence(bk3) >= 6.5 {
                    f0_refined = refine_peak_bin(bk3) * bin_hz;
                    best_b_prior = b_third;
                }
            }
        }


        // Count other strong tonal peaks for harmonic template bank decision
        let mut other_strong_peaks = 0i32;
        if peak_freq < 820.0 {
            for k in min_bin..max_bin {
                let diff = if k > peak_bin { k - peak_bin } else { peak_bin - k };
                if diff <= 4 { continue; }
                let db = MEM.fft_mag[k];
                if db > peak_db - 30.0 && db >= MEM.fft_mag[k - 1] && db >= MEM.fft_mag[k + 1] {
                    if local_prominence(k) >= 5.0 {
                        other_strong_peaks += 1;
                        if other_strong_peaks >= 2 { break; }
                    }
                }
            }
        }


        // Midrange sub-fundamental check (820..1400 Hz: 1 strong lower partial suffices;
        // 1400..2800 Hz: require >= 3 lower partials in the harmonic comb, e.g. G4's n=1,2,3 beneath a loud n=5!)
        let sub_tol = if CFG.sub_tol_db > 0.0 {
            CFG.sub_tol_db.clamp(10.0, 40.0)
        } else {
            25.0
        };
        let mid_sub_drop = (sub_tol - 3.0).max(8.0);
        let mut mid_sub_present = false;
        if peak_freq >= 820.0 && peak_freq < 1400.0 {
            for div in 2..=4 {
                let fc = peak_freq / (div as f32);
                if fc < 180.0 { continue; }
                let need = if div >= 3 { 2 } else { 1 };
                let mut hits = 0i32;
                for m_n in 1..div {
                    let fm = fc * (m_n as f32);
                    let cb = (fm / bin_hz) as usize;
                    let lo = cb.saturating_sub(4).max(1);
                    let hi = (cb + 4).min(HALF_FFT - 2);
                    for kk in lo..=hi {
                        let req_prom = if div >= 3 { 9.0 } else { 6.0 };
                        if MEM.fft_mag[kk] > peak_db - mid_sub_drop && local_prominence(kk) >= req_prom {
                            hits += 1;
                            break;
                        }
                    }
                }
                if hits >= need {
                    mid_sub_present = true;
                    break;
                }
            }
        } else if peak_freq >= 1400.0 && peak_freq < 2800.0 {
            for div in 4..=6 {
                let fc = peak_freq / (div as f32);
                if fc < 250.0 { continue; }
                let mut lower_hits = 0i32;
                for m_n in 1..div {
                    let fm = fc * (m_n as f32);
                    let cb = (fm / bin_hz) as usize;
                    let sr = (((cb as f32) * 0.025) as usize).max(3).min(10);
                    let lo = cb.saturating_sub(sr).max(1);
                    let hi = (cb + sr).min(HALF_FFT - 2);
                    let mut bk = lo;
                    let mut bdb = -150.0f32;
                    for kk in lo..=hi {
                        if MEM.fft_mag[kk] > bdb { bdb = MEM.fft_mag[kk]; bk = kk; }
                    }
                    if bdb > peak_db - 20.0 && local_prominence(bk) >= 9.0 {
                        lower_hits += 1;
                    }
                }
                if lower_hits >= 3 {
                    mid_sub_present = true;
                    break;
                }
            }
        }


        if (peak_freq < 820.0 && other_strong_peaks >= 1) || mid_sub_present {
            // Physically bound m_start so mid_sub_present (loud n=2..6 partial) can never
            // drop a treble note 4 octaves down into m52..m57 (165-220 Hz) room modes.
            let m_start: usize = if mid_sub_present {
                let min_f = peak_freq / 6.5;
                let mf = 69.0 + 12.0 * log2_sym(min_f / CFG.ref_pitch);
                (mf as i32).clamp(52, 89) as usize
            } else {
                21
            };
            let mut best_key_score = -1e9f32;
            let mut best_f0 = peak_freq;
            let mut best_b = best_b_prior;


            for m in m_start..=89 {
                let f_et = CFG.ref_pitch * exp2_f32(((m as f32) - 69.0) / 12.0);
                if f_et > peak_freq * 1.07 { break; }


                let b_list: [f32; 2] = if m <= 36 {
                    [0.00022, 0.00070]
                } else if m <= 48 {
                    [0.00012, 0.00035]
                } else {
                    [est_piano_b(f_et), -1.0]
                };


                let max_n: usize = if m <= 32 { 16 } else if m <= 44 { 12 } else if m <= 64 { 8 } else { 5 };


                for &b_try in &b_list {
                    if b_try < 0.0 { continue; }
                    let score = eval_template_candidate(
                        m, f_et, b_try, max_n, peak_freq, peak_db, min_bin, bin_hz, bass_snr_min,
                    );
                    if score > best_key_score {
                        best_key_score = score;
                        best_f0 = f_et;
                        best_b = b_try;
                    }
                }
            }


            if best_key_score > -1e8 {
                f0_refined = best_f0;
                best_b_prior = best_b;
                let f0_bin = (f0_refined / bin_hz) as usize;
                if f0_bin >= min_bin && f0_bin < HALF_FFT - 2 {
                    let sr = (((f0_bin as f32) * 0.04) as usize).max(2).min(8);
                    let lo = f0_bin.saturating_sub(sr).max(1);
                    let hi = (f0_bin + sr).min(HALF_FFT - 2);
                    let mut bk = lo;
                    let mut bdb = -150.0f32;
                    for kk in lo..=hi {
                        if MEM.fft_mag[kk] > bdb { bdb = MEM.fft_mag[kk]; bk = kk; }
                    }
                    let snap_hz = refine_peak_bin(bk) * bin_hz;
                    if local_prominence(bk) >= 5.5 && bdb > peak_db - 24.0 && (snap_hz - best_f0).abs() <= best_f0 * 0.025 {
                        f0_refined = snap_hz;
                    }
                }
            }
        }


        // 3. Extract partials & robust 1-pass IRLS weighted linear regression on (n^2, (f_n / n)^2)
        let mut valid_harmonics = 0usize;
        let mut max_h_prom = 0.0f32;
        let mut p_n = [0.0f32; MAX_HARMONICS];
        let mut p_f = [0.0f32; MAX_HARMONICS];
        let mut p_w = [0.0f32; MAX_HARMONICS];
        let mut sw = 0.0f32;
        let mut sx = 0.0f32;
        let mut sy = 0.0f32;
        let mut sxx = 0.0f32;
        let mut sxy = 0.0f32;
        let mut f_sum_w = 0.0f32;
        let mut f_sum_val = 0.0f32;


        let m_est = ((69.0 + 12.0 * log2_sym(f0_refined / CFG.ref_pitch) + 0.5) as i32).clamp(21, 108) as usize;
        if m_est >= 84 && LAST_UNPACK_HI < LAST_NEEDED_HI {
            unpack_fft_range(LAST_UNPACK_HI + 1, LAST_NEEDED_HI, LAST_NORM_DB, CFG.noise_att, CFG.noise_rel, LAST_UPD_NOISE);
            LAST_UNPACK_HI = LAST_NEEDED_HI;
        }
        if MEM.b_curve[m_est] > 0.0 && best_b_prior < MEM.b_curve[m_est] * 0.7 {
            best_b_prior = MEM.b_curve[m_est];
        }
        let f0_pred_base = if m_est >= 84 && best_b_prior > 0.0 {
            f0_refined / sqrt_f32(1.0 + best_b_prior)
        } else {
            f0_refined
        };


        for h in 0..MAX_HARMONICS {
            let n = (h + 1) as f32;
            let fn_prior = f0_pred_base * n * sqrt_f32(1.0 + best_b_prior * n * n);
            let expected_bin = (fn_prior / bin_hz) as usize;
            let base = h * 4;
            if expected_bin >= min_bin && expected_bin < HALF_FFT - 2 {
                let max_sr = ((f0_refined * 0.40) / bin_hz) as usize;
                let sr_cap = if expected_bin > 2000 { 64 } else if expected_bin > 1000 { 32 } else { 16 };
                let search_r = (((expected_bin as f32) * 0.036) as usize).max(2).min(max_sr.max(2)).min(sr_cap);
                let lo = expected_bin.saturating_sub(search_r).max(1);
                let hi = (expected_bin + search_r).min(HALF_FFT - 2);
                let mut b_k = lo;
                let mut b_db = -150.0f32;
                for k in lo..=hi {
                    if MEM.fft_mag[k] > b_db { b_db = MEM.fft_mag[k]; b_k = k; }
                }
                let h_snr = b_db - MEM.noise_floor[b_k];
                let h_prom = local_prominence(b_k);
                let h_freq = refine_peak_bin(b_k) * bin_hz;
                MEM.harmonics[base] = h_freq;
                MEM.harmonics[base + 1] = b_db;
                MEM.harmonics[base + 2] = if h_snr > 0.0 { h_snr } else { 0.0 };
                MEM.harmonics[base + 3] = n;


                if h_snr > 12.0 && h_prom >= 5.0 && b_db > peak_db - 32.0 {
                    if h_prom > max_h_prom { max_h_prom = h_prom; }
                    let rel = (b_db - (peak_db - 36.0)).max(1.0);
                    let w = rel * rel * (1.0 / (0.6 + 0.1 * n));
                    let x = n * n;
                    let y = (h_freq / n) * (h_freq / n);
                    p_n[valid_harmonics] = n;
                    p_f[valid_harmonics] = h_freq;
                    p_w[valid_harmonics] = w;
                    valid_harmonics += 1;
                    sw += w; sx += w * x; sy += w * y; sxx += w * x * x; sxy += w * x * y;
                    let f_est_n = h_freq / (n * sqrt_f32(1.0 + best_b_prior * n * n));
                    f_sum_w += w;
                    f_sum_val += w * f_est_n;
                }
            } else {
                MEM.harmonics[base] = 0.0;
                MEM.harmonics[base + 1] = -150.0;
                MEM.harmonics[base + 2] = 0.0;
                MEM.harmonics[base + 3] = n;
            }
        }


        // Singular Harmonic Fallback: if < 2 valid harmonics, lock directly to fundamental with B = 0.0
        let mut locked_pitch = if f_sum_w > 0.0 && valid_harmonics >= 2 { f_sum_val / f_sum_w } else { f0_refined };
        let mut b_val = 0.0f32;
        if valid_harmonics >= 2 {
            let denom = sw * sxx - sx * sx;
            if denom.abs() > 1e-6 {
                let mut slope = (sw * sxy - sx * sy) / denom;
                let mut intercept = (sy - slope * sx) / sw;


                // 1-pass IRLS outlier rejection: drop partials > 2.2% off the fitted inharmonicity line
                // (e.g. room rumble sitting near n=1 or a stray sister-string bleed partial) and re-fit.
                if valid_harmonics >= 4 && intercept > 500.0 {
                    let f0_init = sqrt_f32(intercept);
                    let b_init = {
                        let rb = slope / intercept;
                        if rb > 0.0 && rb < 0.05 { rb } else { best_b_prior }
                    };
                    let mut rsw = 0.0f32; let mut rsx = 0.0f32; let mut rsy = 0.0f32;
                    let mut rsxx = 0.0f32; let mut rsxy = 0.0f32; let mut rin = 0usize;
                    for i in 0..valid_harmonics {
                        let n = p_n[i];
                        let f_fit = n * f0_init * sqrt_f32(1.0 + b_init * n * n);
                        if f_fit > 0.0 && (p_f[i] - f_fit).abs() <= f_fit * 0.022 {
                            let w = p_w[i];
                            let x = n * n;
                            let y = (p_f[i] / n) * (p_f[i] / n);
                            rsw += w; rsx += w * x; rsy += w * y; rsxx += w * x * x; rsxy += w * x * y;
                            rin += 1;
                        }
                    }
                    if rin >= 3 && rin < valid_harmonics {
                        let rden = rsw * rsxx - rsx * rsx;
                        if rden.abs() > 1e-6 {
                            let rslope = (rsw * rsxy - rsx * rsy) / rden;
                            let rint = (rsy - rslope * rsx) / rsw;
                            if rint > 500.0 {
                                slope = rslope;
                                intercept = rint;
                            }
                        }
                    }
                }


                if intercept > 500.0 {
                    let reg_pitch = sqrt_f32(intercept);
                    let ratio = reg_pitch / f0_refined;
                    if ratio > 0.94 && ratio < 1.06 {
                        locked_pitch = reg_pitch;
                        let raw_b = slope / intercept;
                        if raw_b > 0.0 && raw_b < 0.05 { b_val = raw_b; }
                    }
                }
            }
        }


        // Final acceptance guard against sub-250 Hz broadband rumble/ghost locks:
        // Real piano strings below 250 Hz (A0..B3) and pure calibration sines exhibit strong
        // local spectral prominence (>= 30 dB at one or more partials), whereas room rumble
        // and brown-noise ghost locks stay flat (< 14 dB).
        if locked_pitch < 250.0 && max_h_prom < 14.0 {
            return reset_no_lock();
        }

        let midi_f = 69.0 + 12.0 * log2_sym(locked_pitch / CFG.ref_pitch);
        let mut midi = ((midi_f + 0.5) as i32).clamp(21, 108);
        if CFG.locked_midi >= 21 && CFG.locked_midi <= 108 {
            let lock_et = CFG.ref_pitch * exp2_f32(((CFG.locked_midi as f32) - 69.0) / 12.0);
            let lock_target = lock_et * exp2_f32(MEM.stretch[CFG.locked_midi as usize] / 1200.0);
            let lock_cents = 1200.0 * log2_sym(locked_pitch / lock_target);
            if lock_cents.abs() <= CFG.locked_range_cents {
                midi = CFG.locked_midi;
            }
        }
        let et_hz = CFG.ref_pitch * exp2_f32(((midi as f32) - 69.0) / 12.0);
        let target_hz = et_hz * exp2_f32((MEM.stretch[midi as usize] + CFG.float_cents) / 1200.0);
        let cents = 1200.0 * log2_sym(locked_pitch / target_hz);


        if midi == CFG.last_midi { CFG.lock_frames += 1; } else { CFG.last_midi = midi; CFG.lock_frames = 1; }


        let phase_inc = 2.0 * PI * (locked_pitch - target_hz) * ((CFG.hop_samples as f32) / CFG.sample_rate);
        CFG.pll_phase += phase_inc;
        if CFG.pll_phase > PI { CFG.pll_phase -= 2.0 * PI; }
        if CFG.pll_phase < -PI { CFG.pll_phase += 2.0 * PI; }


        let status: u32 = if CFG.lock_frames >= 2 { 2 } else { 1 };
        let confidence = (CFG.lock_frames as f32).min(10.0);


        MEM.stats[0] = scrub_f32(locked_pitch);
        MEM.stats[1] = scrub_f32(cents);
        MEM.stats[2] = confidence;
        MEM.stats[3] = f32::from_bits(midi as u32);
        MEM.stats[4] = scrub_f32(peak_snr);
        MEM.stats[5] = scrub_f32(b_val);
        MEM.stats[6] = f32::from_bits(CFG.startup_frames as u32);
        MEM.stats[7] = f32::from_bits(status);
        MEM.stats[8] = cos_f32(CFG.pll_phase);
        MEM.stats[9] = sin_f32(CFG.pll_phase);
        MEM.stats[10] = target_hz;
        // Unison / false-beat spectral width (cents) around the primary tonal peak
        let mut unison_width = 0.0f32;
        if peak_bin >= 3 && peak_bin + 3 < HALF_FFT && peak_freq > 20.0 {
            let mut w_sum = 0.0f32;
            let mut w_var = 0.0f32;
            let center = peak_freq / bin_hz;
            for kk in (peak_bin - 3)..=(peak_bin + 3) {
                let rel_db = MEM.fft_mag[kk] - peak_db;
                if rel_db > -24.0 {
                    let w = exp2_f32(rel_db * 0.3321928); // 10^(rel_db / 10)
                    let d = (kk as f32) - center;
                    w_sum += w;
                    w_var += w * d * d;
                }
            }
            if w_sum > 0.0 {
                let rms_bins = sqrt_f32(w_var / w_sum);
                // Subtract active-window Hann mainlobe baseline (~0.50 bins at 32768-pt, wider during onset ramp)
                let hann_base = 0.50 * ((FFT_SIZE as f32) / ((CFG.active_len as f32).max(8192.0)));
                let excess_bins = (rms_bins - hann_base).max(0.0);
                if excess_bins > 0.0 {
                    let df_hz = excess_bins * bin_hz;
                    unison_width = (1200.0 * log2_sym(1.0 + df_hz / peak_freq)).min(25.0);
                }
            }
        }
        MEM.stats[11] = scrub_f32(unison_width);


        status as i32
    }
}