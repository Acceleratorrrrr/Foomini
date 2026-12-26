/**
 * Dynamic Album-Art Adaptive Color Engine
 * Extracts vibrant accent & ambient orb colors from cover art
 * and smoothly interpolates CSS custom properties at 60 FPS.
 */
(function (global) {
  const DEFAULT_PALETTE = {
    accent: [120, 168, 255],
    spectrumLight: [64, 98, 210],
    orb1: [96, 148, 255],
    orb2: [186, 104, 245],
    orb3: [45, 196, 190],
  };

  let current = clonePalette(DEFAULT_PALETTE);
  let target = clonePalette(DEFAULT_PALETTE);
  let rafId = null;
  let coverLuminance = { meanLuma: 0.22, brightRatio: 0, darkRatio: 1, suggestedTheme: 'dark' };
  let isMonochromeCover = false;
  let monoBaseLuma = 0.5;
  let rawSpectrumCandidate = null;

  function clonePalette(p) {
    return {
      accent: [...p.accent],
      spectrumLight: [...(p.spectrumLight || DEFAULT_PALETTE.spectrumLight)],
      orb1: [...p.orb1],
      orb2: [...p.orb2],
      orb3: [...p.orb3],
    };
  }

  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h = 0, s = 0, l = (max + min) / 2;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      switch (max) {
        case r: h = (g - b) / d + (g < b ? 6 : 0); break;
        case g: h = (b - r) / d + 2; break;
        case b: h = (r - g) / d + 4; break;
      }
      h /= 6;
    }
    return [h, s, l];
  }

  function hslToRgb(h, s, l) {
    let r, g, b;
    if (s === 0) {
      r = g = b = l;
    } else {
      const hue2rgb = (p, q, t) => {
        if (t < 0) t += 1;
        if (t > 1) t -= 1;
        if (t < 1 / 6) return p + (q - p) * 6 * t;
        if (t < 1 / 2) return q;
        if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
        return p;
      };
      const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
      const p = 2 * l - q;
      r = hue2rgb(p, q, h + 1 / 3);
      g = hue2rgb(p, q, h);
      b = hue2rgb(p, q, h - 1 / 3);
    }
    return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
  }

  function getMonochromeAccent(isLight) {
    // Sleek neutral achromatic accent (zero rainbow tint!) with strong legibility
    return isLight ? [52, 58, 68] : [224, 228, 236];
  }

  function clampAccent(rgb) {
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    if (isMonochromeCover) {
      return getMonochromeAccent(isLight);
    }
    const [h, s, l] = rgbToHsl(rgb[0], rgb[1], rgb[2]);
    // Respect genuinely muted/desaturated covers instead of forcing neon rainbow saturation
    if (s < 0.08) {
      return getMonochromeAccent(isLight);
    }
    const minS = s >= 0.22 ? (isLight ? 0.48 : 0.42) : Math.max(0.10, s * 0.95);
    const nextS = Math.min(0.88, Math.max(minS, s * 1.12));
    const nextL = isLight
      ? Math.min(0.45, Math.max(0.30, l))
      : Math.min(0.76, Math.max(0.58, l));
    return hslToRgb(h, nextS, nextL);
  }

  function applyPaletteToRoot(p) {
    const root = document.documentElement.style;
    root.setProperty('--accent-r', Math.round(p.accent[0]));
    root.setProperty('--accent-g', Math.round(p.accent[1]));
    root.setProperty('--accent-b', Math.round(p.accent[2]));
    root.setProperty('--orb1-r', Math.round(p.orb1[0]));
    root.setProperty('--orb1-g', Math.round(p.orb1[1]));
    root.setProperty('--orb1-b', Math.round(p.orb1[2]));
    root.setProperty('--orb2-r', Math.round(p.orb2[0]));
    root.setProperty('--orb2-g', Math.round(p.orb2[1]));
    root.setProperty('--orb2-b', Math.round(p.orb2[2]));
    root.setProperty('--orb3-r', Math.round(p.orb3[0]));
    root.setProperty('--orb3-g', Math.round(p.orb3[1]));
    root.setProperty('--orb3-b', Math.round(p.orb3[2]));
  }

  function hueDistance(h1, h2) {
    const d = Math.abs(h1 - h2);
    return Math.min(d, 1 - d);
  }

  function computeLightSpectrumColor(c1, ranked) {
    if (isMonochromeCover) {
      return [38, 44, 56]; // Deep graphite ink on light B&W covers
    }
    const [h1, s1] = rgbToHsl(c1[0], c1[1], c1[2]);
    // 1. Prefer a distinct secondary color directly from the album cover (>= 58 deg away from dominant bg hue)
    let picked = null;
    if (Array.isArray(ranked) && ranked.length >= 2) {
      for (let i = 1; i < ranked.length; i++) {
        const cand = ranked[i];
        const [hc, sc] = rgbToHsl(cand[0], cand[1], cand[2]);
        if (sc >= 0.16 && hueDistance(h1, hc) >= 0.16) {
          picked = cand;
          break;
        }
      }
    }
    if (picked) {
      const [hp, sp, lp] = rgbToHsl(picked[0], picked[1], picked[2]);
      const isWarmHue = (hp >= 0.03 && hp <= 0.18);
      const nextS = Math.min(0.94, Math.max(0.68, sp * 1.24));
      // Avoid muddy brown when darkening orange/amber hues; keep jewel-toned richness!
      const nextL = isWarmHue
        ? Math.min(0.50, Math.max(0.42, lp * 0.90))
        : Math.min(0.46, Math.max(0.32, lp * 0.82));
      return hslToRgb(hp, nextS, nextL);
    }
    // 2. Single-hue cover: deepen & richly saturate the cover's own hue (subtle shift for crisp separation)
    const nextS = Math.min(0.92, Math.max(0.64, s1 * 1.25));
    const nextH = (h1 + 0.08) % 1;
    const isWarm = (nextH >= 0.03 && nextH <= 0.18);
    return hslToRgb(nextH, nextS, isWarm ? 0.44 : 0.34);
  }

  function animateToTarget() {
    if (rafId) cancelAnimationFrame(rafId);
    const step = () => {
      let maxDiff = 0;
      for (const key of ['accent', 'spectrumLight', 'orb1', 'orb2', 'orb3']) {
        for (let i = 0; i < 3; i++) {
          const diff = target[key][i] - current[key][i];
          if (Math.abs(diff) > maxDiff) maxDiff = Math.abs(diff);
          current[key][i] += diff * 0.1;
        }
      }
      applyPaletteToRoot(current);
      if (maxDiff > 0.4) {
        rafId = requestAnimationFrame(step);
      } else {
        current = clonePalette(target);
        applyPaletteToRoot(current);
        rafId = null;
      }
    };
    rafId = requestAnimationFrame(step);
  }

  function extractFromDataUrl(dataUrl) {
    return new Promise((resolve) => {
      if (!dataUrl) {
        isMonochromeCover = false;
        coverLuminance = { meanLuma: 0.22, brightRatio: 0, darkRatio: 1, suggestedTheme: 'dark' };
        target = clonePalette(DEFAULT_PALETTE);
        animateToTarget();
        resolve({ ...target, luminance: coverLuminance, isMonochrome: false });
        return;
      }
      const img = new Image();
      img.onload = () => {
        try {
          const size = 48;
          const canvas = document.createElement('canvas');
          canvas.width = size;
          canvas.height = size;
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(img, 0, 0, size, size);
          const pixels = ctx.getImageData(0, 0, size, size).data;

          // Quantize into 12 hue buckets + perceived luminance & monochrome analysis
          const buckets = Array.from({ length: 12 }, () => ({
            r: 0, g: 0, b: 0, weight: 0, count: 0,
          }));
          let totalR = 0, totalG = 0, totalB = 0, totalN = 0;
          let sumLuma = 0, brightCnt = 0, darkCnt = 0;
          let sumSat = 0, chromaticCnt = 0;

          for (let i = 0; i < pixels.length; i += 4) {
            const a = pixels[i + 3];
            if (a < 180) continue;
            const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
            totalR += r; totalG += g; totalB += b; totalN++;
            const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
            sumLuma += luma;
            if (luma >= 0.72) brightCnt++;
            else if (luma <= 0.28) darkCnt++;

            const chroma = Math.max(r, g, b) - Math.min(r, g, b);
            const [h, s, l] = rgbToHsl(r, g, b);
            sumSat += s;
            // Require genuine visible chroma (filters out JPEG noise on B&W covers!)
            if (chroma >= 24 && s >= 0.16 && l >= 0.08 && l <= 0.94) {
              chromaticCnt++;
              const idx = Math.min(11, Math.floor(h * 12));
              const w = (s * s * 2.4 + 0.25) * (1 - Math.abs(l - 0.52) * 1.1);
              buckets[idx].r += r * w;
              buckets[idx].g += g * w;
              buckets[idx].b += b * w;
              buckets[idx].weight += w;
              buckets[idx].count++;
            }
          }

          const meanLuma = totalN > 0 ? sumLuma / totalN : 0.22;
          const brightRatio = totalN > 0 ? brightCnt / totalN : 0;
          const darkRatio = totalN > 0 ? darkCnt / totalN : 1;
          const chromaticRatio = totalN > 0 ? chromaticCnt / totalN : 0;
          const meanSat = totalN > 0 ? sumSat / totalN : 0;
          monoBaseLuma = meanLuma;

          if (totalN > 0) {
            const prevTheme = coverLuminance.suggestedTheme || 'dark';
            let suggestedTheme = prevTheme;
            if (prevTheme === 'dark') {
              if (meanLuma >= 0.58 || (meanLuma >= 0.52 && brightRatio >= 0.42)) {
                suggestedTheme = 'light';
              }
            } else {
              if (meanLuma <= 0.48 && brightRatio <= 0.34) {
                suggestedTheme = 'dark';
              }
            }
            coverLuminance = {
              meanLuma: Number(meanLuma.toFixed(3)),
              brightRatio: Number(brightRatio.toFixed(3)),
              darkRatio: Number(darkRatio.toFixed(3)),
              suggestedTheme,
            };
          }

          // Detect B&W / grayscale / near-monochrome covers cleanly
          isMonochromeCover = (totalN > 0) && (chromaticRatio < 0.055 || meanSat < 0.065);

          if (isMonochromeCover) {
            rawSpectrumCandidate = null;
            const isLight = document.documentElement.getAttribute('data-theme') === 'light';
            const mono = getMonochromeAccent(isLight);
            target = {
              accent: mono,
              spectrumLight: [38, 44, 56],
              orb1: [165, 170, 178],
              orb2: [120, 125, 134],
              orb3: [200, 205, 212],
            };
            animateToTarget();
            resolve({ ...target, luminance: coverLuminance, isMonochrome: true });
            return;
          }

          const ranked = buckets
            .filter((b) => b.weight > 0)
            .sort((a, b) => b.weight - a.weight)
            .map((b) => [b.r / b.weight, b.g / b.weight, b.b / b.weight]);

          let c1, c2, c3;
          if (ranked.length >= 3) {
            c1 = ranked[0];
            c2 = ranked[1];
            c3 = ranked[2];
          } else if (ranked.length === 2) {
            c1 = ranked[0];
            c2 = ranked[1];
            const [h, s, l] = rgbToHsl(...c1);
            c3 = hslToRgb((h + 0.5) % 1, Math.min(0.6, s), Math.min(0.6, l));
          } else if (ranked.length === 1) {
            c1 = ranked[0];
            const [h, s, l] = rgbToHsl(...c1);
            c2 = hslToRgb((h + 0.14) % 1, Math.min(0.75, s), Math.max(0.38, l * 0.85));
            c3 = hslToRgb((h + 0.86) % 1, Math.min(0.7, s), Math.max(0.35, l * 0.78));
          } else {
            // Neutral fallback: stay clean grayscale instead of fabricating rainbow colors!
            isMonochromeCover = true;
            rawSpectrumCandidate = null;
            const isLight = document.documentElement.getAttribute('data-theme') === 'light';
            const mono = getMonochromeAccent(isLight);
            target = { accent: mono, spectrumLight: [38, 44, 56], orb1: [165, 170, 178], orb2: [120, 125, 134], orb3: [200, 205, 212] };
            animateToTarget();
            resolve({ ...target, luminance: coverLuminance, isMonochrome: true });
            return;
          }

          rawSpectrumCandidate = { c1, ranked };
          target = {
            accent: clampAccent(c1),
            spectrumLight: computeLightSpectrumColor(c1, ranked),
            orb1: c1,
            orb2: c2,
            orb3: c3,
          };
          animateToTarget();
          resolve({ ...target, luminance: coverLuminance, isMonochrome: false });
        } catch (e) {
          isMonochromeCover = false;
          target = clonePalette(DEFAULT_PALETTE);
          animateToTarget();
          resolve({ ...target, luminance: coverLuminance, isMonochrome: false });
        }
      };
      img.onerror = () => {
        isMonochromeCover = false;
        target = clonePalette(DEFAULT_PALETTE);
        animateToTarget();
        resolve({ ...target, luminance: coverLuminance, isMonochrome: false });
      };
      img.src = dataUrl;
    });
  }

  function refreshForTheme() {
    target.accent = clampAccent(target.orb1);
    if (isMonochromeCover) {
      target.spectrumLight = [38, 44, 56];
    } else if (rawSpectrumCandidate) {
      target.spectrumLight = computeLightSpectrumColor(rawSpectrumCandidate.c1, rawSpectrumCandidate.ranked);
    }
    animateToTarget();
  }

  function getCurrentAccent() {
    return current.accent.map(Math.round);
  }

  function getTargetAccent() {
    return target.accent.map(Math.round);
  }

  function getCurrentSpectrumColor() {
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    return (isLight ? current.spectrumLight : current.accent).map(Math.round);
  }

  function getCoverLuminance() {
    return coverLuminance;
  }

  function isMonochrome() {
    return isMonochromeCover;
  }

  applyPaletteToRoot(current);

  global.PaletteEngine = {
    extractFromDataUrl,
    refreshForTheme,
    getCurrentAccent,
    getTargetAccent,
    getCurrentSpectrumColor,
    getCoverLuminance,
    isMonochrome,
    reset() {
      isMonochromeCover = false;
      rawSpectrumCandidate = null;
      coverLuminance = { meanLuma: 0.22, brightRatio: 0, darkRatio: 1, suggestedTheme: 'dark' };
      target = clonePalette(DEFAULT_PALETTE);
      animateToTarget();
    },
  };
})(window);
