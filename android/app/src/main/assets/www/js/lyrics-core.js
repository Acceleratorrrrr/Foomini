/**
 * Foomini v2.1.0 Lyrics Core Module (window.LyricsCore)
 *
 * Pure, DOMParser-capable core algorithms shared by lyrics.js & tests:
 *  1. Title / Artist normalization, variant mismatch detection (Live/Remix/TV Size/etc.),
 *     and unified multi-factor candidate scoring (similarity + duration gate + format weight).
 *  2. Native DOMParser AMLL / Apple Music TTML parser supporting:
 *     - Word-by-word timestamps (HH:MM:SS.mmm / MM:SS.mmm / SS.mmm / Xs / Xms)
 *     - Bilingual translations (inline x-translation & iTunesMetadata)
 *     - Romanization (x-roman & iTunesMetadata transliterations)
 *     - Background / harmony vocals (ttm:role="x-bg") preserved structurally
 *     - Duet / vocal agents (ttm:agent & <ttm:agent> metadata) preserved structurally
 *  3. Cross-source translation stitching (+/-250ms start-time tolerance, never altering main word timings).
 *  4. Pseudo word-by-word timing fallback for plain synced LRC with interlude clamping &
 *     character/token length weighting (explicitly flagged isWordByWord: false).
 */
(function (global) {
  const AUDIO_EXT_RX = /\.(flac|mp3|wav|dsf|dff|m4a|aac|ape|tak|ogg|opus|wv|wma|alac|aif|aiff|mka|mp4|webm|cue|iso)$/i;

  const INSTRUMENTAL_PATTERNS = [
    /\binstrumental\b/i,
    /\boff[\s._-]*vocal\b/i,
    /\binst\.?\b/i,
    /\bkaraoke\b/i,
    /\bminus[\s._-]*one\b/i,
    /カラオケ/,
    /インストゥルメンタル/,
    /インスト/,
    /伴奏/,
    /纯音乐/,
    /無声|ボーカルなし/,
  ];

  // Variant detectors that indicate a DIFFERENT recording / tempo / arrangement
  // (Remaster / Deluxe / Stereo are intentionally NOT penalized as timing-breaking variants)
  const VARIANT_RULES = [
    { key: 'live', rx: /(?:\b(?:live|concert|tour|unplugged|bootleg|session)\b|现场版?|演唱会|ライブ)/i },
    { key: 'remix', rx: /(?:\b(?:remix|rmx|rework|mashup|megamix|club\s*mix|extended\s*mix|radio\s*edit|vip\s*mix|dj\s*mix|dub\s*mix|bootleg\s*mix)\b|混音|电音版)/i },
    { key: 'acoustic', rx: /(?:\b(?:acoustic|piano\s*ver\.?|piano\s*version|orchestra|orchestral|symphonic|strings\s*ver\.?|ballad\s*ver\.?|a\s*capella|acapella)\b|不插电|钢琴版|交响版|抒情版)/i },
    { key: 'short', rx: /(?:\b(?:tv\s*size|tv\s*ver\.?|tv\s*edit|short\s*ver\.?|short\s*edit|game\s*size|game\s*ver\.?|anime\s*size|op\s*size|ed\s*size|preview|teaser)\b|电视版|短版)/i },
    { key: 'speed', rx: /(?:\b(?:nightcore|sped\s*up|speed\s*up|slowed|reverb|8d\s*audio)\b|加速版|降调|变速)/i },
    { key: 'cover', rx: /(?:\b(?:cover|tribute|parody|fandub)\b|翻唱|歌ってみた)/i },
    { key: 'dj', rx: /(?:^|[\s(\[（【-])(?:dj版?|dj\s*ver\.?)(?:$|[\s)\]）】-])/i },
  ];

  // ==================== Utility Helpers ====================
  function withTimeout(promise, timeoutMs, fallbackValue = null) {
    if (!timeoutMs || timeoutMs <= 0) {
      return Promise.resolve(promise).catch(() => fallbackValue);
    }
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          resolve(fallbackValue);
        }
      }, timeoutMs);
      Promise.resolve(promise)
        .then((val) => {
          if (!done) {
            done = true;
            clearTimeout(timer);
            resolve(val);
          }
        })
        .catch(() => {
          if (!done) {
            done = true;
            clearTimeout(timer);
            resolve(fallbackValue);
          }
        });
    });
  }

  function unescapeXmlEntities(str) {
    return String(str || '')
      .replace(/&quot;/g, '"')
      .replace(/&apos;|&#0?39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&#10;/g, '\n')
      .replace(/&#13;/g, '\r')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&');
  }

  function isPlaceholderTransText(text) {
    const t = String(text || '').trim();
    if (!t || t === '//' || t === '/' || t === '///' || t === '-' || t === '--') return true;
    return false;
  }

  // ==================== Normalization & Similarity ====================
  function cleanSearchQuery(rawTitle, rawArtist) {
    let title = String(rawTitle || '').trim();
    let artist = String(rawArtist || '').trim();
    let hadAudioExt = false;

    while (AUDIO_EXT_RX.test(title)) {
      title = title.replace(AUDIO_EXT_RX, '').trim();
      hadAudioExt = true;
    }

    if (hadAudioExt) {
      title = title.replace(/^\d{1,3}\s*[-._\s]\s*/, '').trim();
      if (!artist) {
        const sep = title.indexOf(' - ');
        if (sep > 0 && sep < title.length - 3) {
          artist = title.slice(0, sep).trim();
          title = title.slice(sep + 3).trim();
        }
      }
    }

    return { title, artist, hadAudioExt };
  }

  function normalizeTitle(str) {
    if (!str) return '';
    let s = String(str).normalize('NFKC').toLowerCase();
    while (AUDIO_EXT_RX.test(s) || /\.(lrc|txt|ttml)$/i.test(s)) {
      s = s.replace(AUDIO_EXT_RX, '').replace(/\.(lrc|txt|ttml)$/i, '');
    }
    s = s.replace(/^\d{1,3}[\s._-]+/, '');
    // Strip featuring credits in titles (e.g., "Song feat. Artist")
    const strippedFeat = s.replace(/\s+(?:feat\.?|ft\.?|featuring)\s+[^(\[（【]+$/i, '');
    const core = strippedFeat
      .replace(/[\(\[（【「『][^)\]）】」』]*[\)\]）】」』]/g, ' ')
      .replace(/[-~～—–_·・:;'"!?！？.,。、/\\|<>＜＞]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return core || s.replace(/[-~～—–_·・:;'"!?！？.,。、/\\|<>＜＞\s]+/g, '').trim();
  }

  function compactTitle(str) {
    return normalizeTitle(str).replace(/\s+/g, '');
  }

  function splitArtists(artistInput) {
    const arr = Array.isArray(artistInput) ? artistInput : [artistInput];
    const out = [];
    const seen = new Set();
    for (const raw of arr) {
      if (!raw) continue;
      const parts = String(raw)
        .normalize('NFKC')
        .split(/\s*(?:\/|、|,|，|;|&|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|×|\bwith\b)\s*/i);
      for (const p of parts) {
        const c = compactTitle(p);
        if (c && !seen.has(c)) {
          seen.add(c);
          out.push(c);
        }
      }
    }
    return out;
  }

  function detectTrackVariants(str) {
    const s = String(str || '').normalize('NFKC');
    const found = new Set();
    for (const rule of VARIANT_RULES) {
      if (rule.rx.test(s)) found.add(rule.key);
    }
    return found;
  }

  function hasVariantMismatch(localStr, candStr) {
    const a = detectTrackVariants(localStr);
    const b = detectTrackVariants(candStr);
    for (const k of a) if (!b.has(k)) return true;
    for (const k of b) if (!a.has(k)) return true;
    return false;
  }

  function isLikelyInstrumental(track) {
    const title = track?.title || '';
    const filename = (track?.path || '').split(/[\\/]/).pop() || '';
    const album = track?.album || '';
    const genre = track?.genre || '';
    for (const rx of INSTRUMENTAL_PATTERNS) {
      if (rx.test(title) || rx.test(filename)) return true;
    }
    if (/\binstrumental\b|纯音乐|feel\s*classics/i.test(album) && !/suara|vocal|feat\./i.test(track?.artist || '')) {
      if (/classical|instrumental|acoustic/i.test(genre)) return true;
    }
    return false;
  }

  function diceSimilarity(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
    const bigrams = new Map();
    for (let i = 0; i < a.length - 1; i++) {
      const bg = a.slice(i, i + 2);
      bigrams.set(bg, (bigrams.get(bg) || 0) + 1);
    }
    let inter = 0;
    for (let i = 0; i < b.length - 1; i++) {
      const bg = b.slice(i, i + 2);
      const cnt = bigrams.get(bg) || 0;
      if (cnt > 0) {
        bigrams.set(bg, cnt - 1);
        inter++;
      }
    }
    return (2 * inter) / (a.length - 1 + (b.length - 1));
  }

  function computeSingleTitleSim(localCompact, candCompact) {
    if (!localCompact || !candCompact) return 0;
    if (localCompact === candCompact) return 1.0;
    const sim = diceSimilarity(localCompact, candCompact);
    const minLen = Math.min(localCompact.length, candCompact.length);
    const maxLen = Math.max(localCompact.length, candCompact.length);
    const ratio = maxLen > 0 ? minLen / maxLen : 0;
    const contains = (localCompact.includes(candCompact) || candCompact.includes(localCompact)) && ratio >= 0.72;
    if (contains) return Math.max(sim, 0.86 + ratio * 0.1);
    return sim;
  }

  function computeBestTitleSim(localTitle, candTitles) {
    const localCompact = compactTitle(localTitle);
    if (!localCompact) return { sim: 0, matchedTitle: '' };
    const list = Array.isArray(candTitles) ? candTitles : [candTitles];
    let bestSim = 0;
    let bestRaw = '';
    for (const raw of list) {
      if (!raw) continue;
      const cc = compactTitle(raw);
      const sim = computeSingleTitleSim(localCompact, cc);
      if (sim > bestSim) {
        bestSim = sim;
        bestRaw = raw;
      }
    }
    return { sim: bestSim, matchedTitle: bestRaw };
  }

  function computeArtistSimilarity(localArtist, candArtistOrArr) {
    const localList = splitArtists(localArtist);
    const candList = splitArtists(candArtistOrArr);
    if (!localList.length || !candList.length) return { sim: null, score: 0 };

    let best = 0;
    let overlapHits = 0;
    for (const la of localList) {
      let bestForLa = 0;
      for (const ca of candList) {
        if (la === ca) {
          bestForLa = 1.0;
          break;
        }
        if (la.includes(ca) || ca.includes(la)) {
          const r = Math.min(la.length, ca.length) / Math.max(la.length, ca.length);
          bestForLa = Math.max(bestForLa, r >= 0.5 ? 0.9 : 0.75);
        } else {
          bestForLa = Math.max(bestForLa, diceSimilarity(la, ca));
        }
      }
      if (bestForLa >= 0.72) overlapHits++;
      if (bestForLa > best) best = bestForLa;
    }

    const coverage = overlapHits / localList.length;
    const sim = Math.min(1, best * 0.75 + coverage * 0.25);
    let score = 0;
    if (sim >= 0.92) score = 20;
    else if (sim >= 0.75) score = 15;
    else if (sim >= 0.55) score = 8;
    else if (sim < 0.25) score = -6;
    return { sim, score };
  }

  // ==================== Unified Multi-Factor Candidate Scorer ====================
  /**
   * Scores a lyric candidate on a unified scale:
   *  - Title normalized similarity: 0 .. 55 pts (strict gate >= 0.78)
   *  - Artist normalized similarity: -6 .. +20 pts
   *  - Duration delta gating:
   *      <= 2.0s  -> +20 pts (full marks)
   *      <= 4.0s  -> +12 pts
   *      <= 6.0s  -> +4 pts
   *      6..12s   -> -22 pts (heavy penalty)
   *      > 12.0s  -> -40 pts (severe penalty; strict reject > 15s or > 10s with variant cue)
   *  - Live / Remix / Acoustic / TV Size / Cover variant mismatch: -35 pts (strict reject)
   *  - Instrumental mismatch: hard reject
   *  - Format weight:
   *      True word-by-word (isWordByWord === true): +28 pts (+4 TTML curation bonus)
   *      Synced line-by-line LRC: +8 pts
   *      Unsynced plain text: -18 pts
   *      Bilingual translation (hasTrans === true): +10 pts
   *      Romanization (hasRomaji === true): +2 pts
   */
  function scoreCandidate(localTrack, cand, { strict = true, parsed = null } = {}) {
    const localTitle = String(localTrack?.title || '').trim();
    const candTitles = Array.isArray(cand?.titles) && cand.titles.length
      ? cand.titles
      : [cand?.title || ''];
    const primaryCandTitle = candTitles[0] || '';

    const { sim: titleSim, matchedTitle } = computeBestTitleSim(localTitle, candTitles);
    if (!titleSim) {
      return {
        matched: false, score: -100, titleSim: 0, artistSim: null,
        durationDiff: null, durLevel: 'unknown', variantMismatch: false,
        formatScore: 0, reason: 'empty_title',
      };
    }

    // Hard gate: instrumental mismatch
    const localInst = INSTRUMENTAL_PATTERNS.some((rx) => rx.test(localTitle));
    const candInst = INSTRUMENTAL_PATTERNS.some((rx) => rx.test(matchedTitle || primaryCandTitle));
    if (candInst !== localInst) {
      return {
        matched: false, score: -100, titleSim, artistSim: null,
        durationDiff: null, durLevel: 'unknown', variantMismatch: true,
        formatScore: 0, reason: 'instrumental_mismatch',
      };
    }

    // Variant mismatch (Live / Remix / Acoustic / TV Size / Speed / Cover / DJ)
    const variantTarget = `${matchedTitle || primaryCandTitle} ${cand?.album || ''}`;
    const localVariantText = `${localTitle} ${localTrack?.album || ''}`;
    const variantMismatch = hasVariantMismatch(localTitle, matchedTitle || primaryCandTitle)
      || (detectTrackVariants(variantTarget).has('live') !== detectTrackVariants(localVariantText).has('live'))
      || (detectTrackVariants(variantTarget).has('remix') !== detectTrackVariants(localVariantText).has('remix'));

    const titleScore = titleSim >= 0.999 ? 55 : titleSim * 52;
    const artRes = computeArtistSimilarity(localTrack?.artist || '', cand?.artists || cand?.artist || '');

    // Duration delta gating (use parsed TTML duration if candidate duration was unknown)
    const localDur = Number(localTrack?.duration) || 0;
    const candDur = Number(cand?.duration) || Number(parsed?.durationSec) || 0;
    let durationDiff = null;
    let durSignedDiff = null;
    let durScore = 0;
    let durLevel = 'unknown';

    if (localDur > 10 && candDur > 10) {
      durSignedDiff = candDur - localDur;
      durationDiff = Math.abs(durSignedDiff);
      if (durationDiff <= 2.0) {
        durScore = 20;
        durLevel = 'exact';
      } else if (durationDiff <= 4.0) {
        durScore = 12;
        durLevel = 'close';
      } else if (durationDiff <= 6.0) {
        durScore = 4;
        durLevel = 'ok';
      } else if (durationDiff <= 12.0) {
        durScore = -22;
        durLevel = 'warn';
      } else {
        durScore = -40;
        durLevel = 'mismatch';
      }
    }

    const variantPenalty = variantMismatch ? -35 : 0;

    // Format weight (exact if `parsed` is given, else gentle pre-fetch hint)
    let formatScore = 0;
    if (parsed) {
      if (parsed.isWordByWord) {
        formatScore += 28;
        if (parsed.format === 'ttml' || cand?.source === 'AMLL TTML') formatScore += 4;
      } else if (parsed.synced) {
        formatScore += 8;
      } else {
        formatScore -= 18;
      }
      if (parsed.hasTrans || (Array.isArray(parsed.lines) && parsed.lines.some((l) => !!l.trans))) {
        formatScore += 10;
      }
      if (parsed.hasRomaji || (Array.isArray(parsed.lines) && parsed.lines.some((l) => !!l.romaji))) {
        formatScore += 2;
      }
    } else {
      // Pre-fetch hints for candidate ranking before download
      const fmtHint = String(cand?.formatHint || '').toLowerCase();
      if (fmtHint === 'ttml' || cand?.source === 'AMLL TTML') formatScore += 16;
      else if (cand?.isWordByWordHint) formatScore += 12;
      else if (fmtHint === 'plain' || cand?.source === 'eLyrics') formatScore -= 14;
      else if (cand?.source === '网易云音乐' || cand?.source === 'QQ音乐') formatScore += 6;
      else if (cand?.source === '酷狗音乐') formatScore += 4;
      else if (cand?.source === 'LRCLIB') formatScore += 2;
      if (cand?.hasTransHint) formatScore += 4;
      if (cand?.idMatched) formatScore += 10; // Direct NCM/QQ ID hit in AMLL DB
    }

    const totalScore = Math.round((titleScore + artRes.score + durScore + variantPenalty + formatScore) * 100) / 100;

    // Strict matching gates
    let matched = true;
    let reason = 'ok';
    if (titleSim < 0.78) {
      matched = false;
      reason = 'low_title_sim';
    } else if (strict && variantMismatch) {
      matched = false;
      reason = 'variant_mismatch';
    } else if (strict && durationDiff !== null && durationDiff > 15.0) {
      matched = false;
      reason = 'duration_mismatch';
    } else if (strict && durationDiff !== null && durationDiff > 8.0 && titleSim < 0.92) {
      matched = false;
      reason = 'duration_and_title_weak';
    } else if (strict && totalScore < 42) {
      matched = false;
      reason = 'low_total_score';
    }

    return {
      matched,
      score: totalScore,
      titleSim,
      artistSim: artRes.sim,
      durationDiff,
      durSignedDiff,
      durLevel,
      variantMismatch,
      formatScore,
      reason,
    };
  }

  function evaluateCandidateMatch(localTrack, candTitle, candArtist, candDurationSec) {
    const res = scoreCandidate(
      localTrack,
      { title: candTitle, artist: candArtist, duration: candDurationSec },
      { strict: true }
    );
    return {
      matched: res.matched,
      score: res.score / 100,
      rawScore: res.score,
      durationDiff: res.durationDiff,
      variantMismatch: res.variantMismatch,
      reason: res.reason,
    };
  }

  function formatDurationDiffText(durSignedDiff) {
    if (durSignedDiff === null || durSignedDiff === undefined || !Number.isFinite(durSignedDiff)) return '';
    const abs = Math.abs(durSignedDiff);
    if (abs < 0.5) return '时长一致';
    const sign = durSignedDiff >= 0 ? '+' : '-';
    return `Δ ${sign}${abs.toFixed(1)}s`;
  }

  // ==================== Native DOMParser AMLL / Apple Music TTML Parser ====================
  const TTM_NS = 'http://www.w3.org/ns/ttml#metadata';
  const ITUNES_NS = 'http://music.apple.com/lyric-ttml-internal';
  const AMLL_NS = 'http://www.example.com/ns/amll';

  function parseTtmlTime(raw) {
    if (raw === null || raw === undefined) return NaN;
    const s = String(raw).trim();
    if (!s) return NaN;

    // Metric suffix forms: 12.34s, 1234ms, 1.5m, 1h
    const unitM = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/i.exec(s);
    if (unitM) {
      const val = parseFloat(unitM[1]);
      const unit = unitM[2].toLowerCase();
      if (unit === 'ms') return val / 1000;
      if (unit === 's') return val;
      if (unit === 'm') return val * 60;
      if (unit === 'h') return val * 3600;
    }

    // Clock forms: HH:MM:SS.mmm | MM:SS.mmm | SS.mmm
    const parts = s.split(':');
    if (parts.length === 1) {
      const sec = parseFloat(parts[0]);
      return Number.isFinite(sec) ? sec : NaN;
    }
    if (parts.length === 2) {
      const m = parseInt(parts[0], 10);
      const sec = parseFloat(parts[1]);
      return (Number.isFinite(m) && Number.isFinite(sec)) ? m * 60 + sec : NaN;
    }
    if (parts.length === 3) {
      const h = parseInt(parts[0], 10);
      const m = parseInt(parts[1], 10);
      const sec = parseFloat(parts[2]);
      return (Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(sec)) ? h * 3600 + m * 60 + sec : NaN;
    }
    return NaN;
  }

  function getAttrAny(el, localName, prefixedName, nsUri) {
    if (!el || typeof el.getAttribute !== 'function') return '';
    if (nsUri && typeof el.getAttributeNS === 'function') {
      const v = el.getAttributeNS(nsUri, localName);
      if (v) return v;
    }
    if (prefixedName) {
      const v = el.getAttribute(prefixedName);
      if (v) return v;
    }
    return el.getAttribute(localName) || '';
  }

  function isChineseLang(lang) {
    return /^zh(?:-|$)/i.test(String(lang || '').trim());
  }

  function pickPreferredTranslation(existing, nextText, existingLang, nextLang) {
    const cleanNext = String(nextText || '').trim();
    if (!cleanNext || isPlaceholderTransText(cleanNext)) return { text: existing, lang: existingLang };
    if (!existing) return { text: cleanNext, lang: nextLang || '' };
    // Prefer Simplified Chinese over other languages if multiple translations exist
    const curZhCn = /^zh-(?:cn|hans|sg)/i.test(existingLang || '');
    const nextZhCn = /^zh-(?:cn|hans|sg)/i.test(nextLang || '');
    if (!curZhCn && nextZhCn) return { text: cleanNext, lang: nextLang || '' };
    if (!isChineseLang(existingLang) && isChineseLang(nextLang)) return { text: cleanNext, lang: nextLang || '' };
    return { text: existing, lang: existingLang };
  }

  function extractSpanSequence(containerEl, fallbackBegin, fallbackEnd) {
    const words = [];
    const plainParts = [];
    const bgLines = [];
    let trans = '';
    let transLang = '';
    let romaji = '';

    const nodes = containerEl.childNodes || [];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      // Text node (nodeType === 3)
      if (node.nodeType === 3) {
        const rawTxt = node.nodeValue || '';
        if (!rawTxt) continue;
        if (/^\s+$/.test(rawTxt)) {
          // Preserve single inter-word space cleanly on previous timed word & plain text
          if (words.length > 0 && !/\s$/.test(words[words.length - 1].text)) {
            words[words.length - 1].text += ' ';
          }
          if (plainParts.length > 0 && !/\s$/.test(plainParts[plainParts.length - 1])) {
            plainParts.push(' ');
          }
        } else {
          plainParts.push(rawTxt);
        }
        continue;
      }

      if (node.nodeType !== 1) continue;
      const tag = (node.localName || node.nodeName || '').toLowerCase();
      if (tag === 'br') {
        plainParts.push(' ');
        continue;
      }
      if (tag !== 'span') continue;

      const role = getAttrAny(node, 'role', 'ttm:role', TTM_NS).toLowerCase();
      const lang = getAttrAny(node, 'lang', 'xml:lang', 'http://www.w3.org/XML/1998/namespace');

      if (role === 'x-translation') {
        const picked = pickPreferredTranslation(trans, node.textContent || '', transLang, lang);
        trans = picked.text;
        transLang = picked.lang;
        continue;
      }

      if (role === 'x-roman') {
        const rTxt = (node.textContent || '').trim();
        if (rTxt && !romaji) romaji = rTxt;
        continue;
      }

      if (role === 'x-bg') {
        const bgBegin = parseTtmlTime(node.getAttribute('begin'));
        const bgEnd = parseTtmlTime(node.getAttribute('end'));
        const sub = extractSpanSequence(node, bgBegin, bgEnd);
        const bgStart = Number.isFinite(bgBegin)
          ? bgBegin
          : (sub.words.length ? sub.words[0].start : fallbackBegin);
        const bgFinish = Number.isFinite(bgEnd)
          ? bgEnd
          : (sub.words.length ? sub.words[sub.words.length - 1].end : fallbackEnd);
        const bgText = (sub.words.length ? sub.words.map((w) => w.text).join('') : sub.plainText).trim();
        if (bgText) {
          bgLines.push({
            time: Number.isFinite(bgStart) ? bgStart : 0,
            endTime: Number.isFinite(bgFinish) ? Math.max(bgStart + 0.1, bgFinish) : (Number.isFinite(bgStart) ? bgStart + 1.5 : 0),
            text: bgText,
            trans: sub.trans,
            romaji: sub.romaji,
            words: sub.words.length >= 1 ? sub.words : null,
            isWordByWord: sub.words.length >= 2,
            isBg: true,
          });
        }
        continue;
      }

      // Timed vocal syllable / word span
      const wBegin = parseTtmlTime(node.getAttribute('begin'));
      const wEnd = parseTtmlTime(node.getAttribute('end'));
      const wText = node.textContent || '';
      if (!wText) continue;

      if (Number.isFinite(wBegin)) {
        if (/^\s+$/.test(wText)) {
          if (words.length > 0 && !/\s$/.test(words[words.length - 1].text)) {
            words[words.length - 1].text += ' ';
          }
          continue;
        }
        const safeEnd = Number.isFinite(wEnd)
          ? Math.max(wBegin + 0.03, wEnd)
          : (Number.isFinite(fallbackEnd) ? Math.max(wBegin + 0.05, fallbackEnd) : wBegin + 0.35);
        words.push({ start: wBegin, end: safeEnd, text: wText });
        plainParts.push(wText);
      } else {
        // Untimed nested span (rare)
        plainParts.push(wText);
      }
    }

    // Trim trailing whitespace on the last word while preserving inter-word spaces
    if (words.length > 0) {
      words[0].text = words[0].text.replace(/^\s+/, '');
      words[words.length - 1].text = words[words.length - 1].text.replace(/\s+$/, '');
    }
    const cleanWords = words.filter((w) => w.text.length > 0);
    const plainText = plainParts.join('').replace(/\s+/g, ' ').trim();

    return { words: cleanWords, plainText, trans, romaji, bgLines };
  }

  function parseTtmlText(xmlText) {
    const raw = String(xmlText || '').trim();
    if (!raw || !/<tt\b/i.test(raw) || typeof global.DOMParser !== 'function') {
      return null;
    }

    let doc = null;
    try {
      const parser = new global.DOMParser();
      doc = parser.parseFromString(raw, 'application/xml');
      if (!doc || doc.querySelector('parsererror')) {
        return null;
      }
    } catch {
      return null;
    }

    // 1. Parse <head><metadata> agents, amll:meta, and iTunesMetadata translations/transliterations
    const agents = {};
    const agentOrder = [];
    const meta = {};
    const itunesTransMap = new Map(); // key -> { text, lang }
    const itunesRomanMap = new Map(); // key -> text

    const allElements = doc.getElementsByTagName('*');
    for (let i = 0; i < allElements.length; i++) {
      const el = allElements[i];
      const ln = (el.localName || el.nodeName || '').toLowerCase();
      if (ln === 'agent') {
        const id = getAttrAny(el, 'id', 'xml:id', 'http://www.w3.org/XML/1998/namespace') || el.getAttribute('id');
        const type = el.getAttribute('type') || 'person';
        if (id) {
          agents[id] = { id, type };
          if (!agentOrder.includes(id)) agentOrder.push(id);
        }
      } else if (ln === 'meta' && (el.namespaceURI === AMLL_NS || (el.nodeName || '').toLowerCase().startsWith('amll:'))) {
        const k = el.getAttribute('key');
        const v = el.getAttribute('value');
        if (k && v !== null && v !== undefined) {
          if (!meta[k]) meta[k] = [];
          meta[k].push(v);
        }
      } else if (ln === 'translation') {
        const lang = getAttrAny(el, 'lang', 'xml:lang', 'http://www.w3.org/XML/1998/namespace');
        const texts = el.getElementsByTagName('*');
        for (let j = 0; j < texts.length; j++) {
          const te = texts[j];
          if ((te.localName || '').toLowerCase() !== 'text') continue;
          const forKey = te.getAttribute('for');
          if (!forKey) continue;
          const cur = itunesTransMap.get(forKey) || { text: '', lang: '' };
          const picked = pickPreferredTranslation(cur.text, te.textContent || '', cur.lang, lang);
          if (picked.text) itunesTransMap.set(forKey, picked);
        }
      } else if (ln === 'transliteration') {
        const texts = el.getElementsByTagName('*');
        for (let j = 0; j < texts.length; j++) {
          const te = texts[j];
          if ((te.localName || '').toLowerCase() !== 'text') continue;
          const forKey = te.getAttribute('for');
          const val = (te.textContent || '').trim();
          if (forKey && val && !itunesRomanMap.has(forKey)) {
            itunesRomanMap.set(forKey, val);
          }
        }
      }
    }

    // 2. Parse <body dur="..."> and all <p> lines
    const bodyEl = doc.getElementsByTagName('body')[0] || doc.getElementsByTagNameNS('*', 'body')[0];
    if (!bodyEl) return null;
    let durationSec = parseTtmlTime(bodyEl.getAttribute('dur'));
    if (!Number.isFinite(durationSec)) durationSec = 0;

    const pList = bodyEl.getElementsByTagName('p');
    const pEls = pList.length ? pList : bodyEl.getElementsByTagNameNS('*', 'p');
    const lines = [];
    const seenLineAgents = new Set();

    for (let i = 0; i < pEls.length; i++) {
      const p = pEls[i];
      const begin = parseTtmlTime(p.getAttribute('begin'));
      const end = parseTtmlTime(p.getAttribute('end'));
      const agent = getAttrAny(p, 'agent', 'ttm:agent', TTM_NS);
      const itunesKey = getAttrAny(p, 'key', 'itunes:key', ITUNES_NS);
      const parentDiv = p.parentNode && p.parentNode.nodeType === 1 ? p.parentNode : null;
      const songPart = parentDiv ? getAttrAny(parentDiv, 'songPart', 'itunes:songPart', ITUNES_NS) : '';

      const seq = extractSpanSequence(p, begin, end);
      const lineStart = Number.isFinite(begin)
        ? begin
        : (seq.words.length ? seq.words[0].start : NaN);
      if (!Number.isFinite(lineStart)) continue;

      const lineEnd = Number.isFinite(end)
        ? Math.max(lineStart + 0.1, end)
        : (seq.words.length ? Math.max(lineStart + 0.1, seq.words[seq.words.length - 1].end) : lineStart + 2.5);

      const mainText = (seq.words.length ? seq.words.map((w) => w.text).join('') : seq.plainText).trim();
      if (!mainText && !seq.bgLines.length) continue;

      let trans = seq.trans;
      if (!trans && itunesKey && itunesTransMap.has(itunesKey)) {
        trans = itunesTransMap.get(itunesKey).text;
      }
      let romaji = seq.romaji;
      if (!romaji && itunesKey && itunesRomanMap.has(itunesKey)) {
        romaji = itunesRomanMap.get(itunesKey);
      }

      if (agent) {
        seenLineAgents.add(agent);
        if (!agentOrder.includes(agent)) agentOrder.push(agent);
      }

      const lineHasRealWords = seq.words.length >= 2 || (seq.words.length === 1 && seq.words[0].end > seq.words[0].start + 0.05);
      lines.push({
        time: lineStart,
        endTime: lineEnd,
        text: mainText || (seq.bgLines[0]?.text || ''),
        trans: trans || '',
        romaji: romaji || '',
        words: lineHasRealWords ? seq.words : null,
        isWordByWord: lineHasRealWords,
        isEstimatedWords: false,
        agent: agent || '',
        agentType: agent && agents[agent] ? agents[agent].type : '',
        isDuet: false, // Resolved below once all agents are known
        songPart: songPart || '',
        bg: seq.bgLines.length ? seq.bgLines[0] : null,
        bgLines: seq.bgLines,
      });
    }

    if (!lines.length) return null;
    lines.sort((a, b) => a.time - b.time);

    // Resolve primary agent vs duet/secondary agent cleanly
    const primaryAgent = agentOrder.find((id) => agents[id]?.type === 'person') || agentOrder[0] || 'v1';
    const hasDuet = seenLineAgents.size >= 2;
    if (hasDuet) {
      for (const l of lines) {
        if (l.agent && l.agent !== primaryAgent) {
          l.isDuet = true;
        }
      }
    }

    // Clamp overlapping word end times strictly within next line boundary (if same agent)
    for (let i = 0; i < lines.length; i++) {
      const cur = lines[i];
      if (cur.words && cur.words.length) {
        const lastW = cur.words[cur.words.length - 1];
        const nextLine = lines[i + 1];
        if (nextLine && (!cur.agent || !nextLine.agent || cur.agent === nextLine.agent) && lastW.end > nextLine.time + 0.15) {
          lastW.end = Math.max(lastW.start + 0.06, nextLine.time - 0.03);
        }
      }
    }

    if (!durationSec) {
      const last = lines[lines.length - 1];
      durationSec = Math.max(last.endTime || 0, last.time || 0);
    }

    const realWordLineCount = lines.filter((l) => l.isWordByWord).length;
    const isWordByWord = realWordLineCount >= Math.max(1, Math.floor(lines.length * 0.25));
    const hasTrans = lines.some((l) => !!l.trans);
    const hasRomaji = lines.some((l) => !!l.romaji);
    const hasBg = lines.some((l) => Array.isArray(l.bgLines) && l.bgLines.length > 0);

    return {
      synced: true,
      isWordByWord,
      hasWords: isWordByWord,
      hasTrans,
      hasRomaji,
      hasBg,
      hasDuet,
      format: 'ttml',
      durationSec,
      agents,
      meta,
      offsetMs: 0,
      delaySec: 0,
      lines,
    };
  }

  // ==================== Cross-Source Translation Stitching (+/-250ms) ====================
  function extractDonorTranslationEntries(donor) {
    const out = [];
    if (!donor) return out;
    const lines = Array.isArray(donor.lines) ? donor.lines : [];
    for (const l of lines) {
      if (typeof l.time !== 'number' || l.time < 0) continue;
      const t = String(l.trans || '').trim();
      if (t && !isPlaceholderTransText(t)) {
        out.push({ time: l.time, text: t });
      }
    }
    if (out.length) return out;

    // Fallback: parse rawTrans LRC string directly if donor didn't pre-attach
    if (donor.rawTrans) {
      const timeRx = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
      for (const rawLine of String(unescapeXmlEntities(donor.rawTrans)).split(/\r?\n/)) {
        const line = rawLine.replace(/^\uFEFF/, '');
        const times = [];
        let m;
        timeRx.lastIndex = 0;
        while ((m = timeRx.exec(line)) !== null) {
          const min = parseInt(m[1], 10) || 0;
          const sec = parseInt(m[2], 10) || 0;
          const f = m[3] || '0';
          const ms = f.length === 3 ? parseInt(f, 10) : f.length === 2 ? parseInt(f, 10) * 10 : parseInt(f, 10) * 100;
          times.push(min * 60 + sec + ms / 1000);
        }
        const txt = line.replace(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g, '').trim();
        if (times.length && txt && !isPlaceholderTransText(txt)) {
          for (const tm of times) out.push({ time: tm, text: txt });
        }
      }
    }
    out.sort((a, b) => a.time - b.time);
    return out;
  }

  /**
   * Stitches translation track from high-scoring parallel donor candidates (durationDiff <= 3s)
   * onto a primary word-by-word lyric result using strict +/-250ms start-time tolerance.
   * NEVER modifies main track line times or word timings!
   */
  function stitchTranslationTracks(primaryParsed, donors, { toleranceSec = 0.25, maxDurationDiffSec = 3.0 } = {}) {
    if (!primaryParsed || !Array.isArray(primaryParsed.lines) || !primaryParsed.lines.length) {
      return { stitched: false, matchedCount: 0, donorSource: '' };
    }
    const mainLines = primaryParsed.lines;
    const validMainCount = mainLines.filter((l) => typeof l.time === 'number' && l.time >= 0 && l.text).length;
    if (!validMainCount) return { stitched: false, matchedCount: 0, donorSource: '' };

    const existingTransCount = mainLines.filter((l) => !!l.trans).length;
    const alreadySubstantial = existingTransCount >= (validMainCount <= 3 ? validMainCount : Math.max(2, Math.floor(validMainCount * 0.25)));
    if (alreadySubstantial) {
      return { stitched: false, matchedCount: 0, donorSource: '' };
    }

    const minRequired = validMainCount <= 3 ? 1 : Math.max(2, Math.floor(validMainCount * 0.2));
    let bestPlan = null;

    for (const donor of (donors || [])) {
      if (!donor) continue;
      if (donor.durationDiff !== null && donor.durationDiff !== undefined && donor.durationDiff > maxDurationDiffSec) {
        continue;
      }
      const transEntries = extractDonorTranslationEntries(donor);
      if (!transEntries.length) continue;

      // Optimal 1-to-1 greedy matching strictly within +/- toleranceSec
      const pairs = [];
      for (let i = 0; i < mainLines.length; i++) {
        const ml = mainLines[i];
        if (typeof ml.time !== 'number' || ml.time < 0 || ml.trans) continue;
        for (let j = 0; j < transEntries.length; j++) {
          const te = transEntries[j];
          if (ml.text === te.text) continue;
          const diff = Math.abs(ml.time - te.time);
          if (diff <= toleranceSec + 1e-6) {
            pairs.push({ i, j, diff });
          }
        }
      }
      if (!pairs.length) continue;

      pairs.sort((a, b) => a.diff - b.diff);
      const usedMain = new Set();
      const usedDonor = new Set();
      const assignments = [];
      let totalDiff = 0;
      for (const p of pairs) {
        if (usedMain.has(p.i) || usedDonor.has(p.j)) continue;
        usedMain.add(p.i);
        usedDonor.add(p.j);
        assignments.push({ mainIdx: p.i, text: transEntries[p.j].text });
        totalDiff += p.diff;
      }

      if (assignments.length < minRequired) continue;
      const avgDiff = totalDiff / assignments.length;
      const planScore = assignments.length * 10 - avgDiff * 10 + (Number(donor.score) || 0) * 0.05;
      if (!bestPlan || planScore > bestPlan.planScore) {
        bestPlan = {
          planScore,
          assignments,
          donorSource: donor.source || '',
        };
      }
    }

    if (!bestPlan) {
      return { stitched: false, matchedCount: 0, donorSource: '' };
    }

    // Apply ONLY `.trans` — never touch `.time`, `.endTime`, or `.words`!
    for (const a of bestPlan.assignments) {
      mainLines[a.mainIdx].trans = a.text;
    }
    primaryParsed.hasTrans = true;
    primaryParsed.transSource = bestPlan.donorSource;
    return {
      stitched: true,
      matchedCount: bestPlan.assignments.length,
      donorSource: bestPlan.donorSource,
    };
  }

  // ==================== Pseudo Word-by-Word Fallback Estimation ====================
  const CJK_CHAR_RX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\u31f0-\u31ff]/;
  const SMALL_KANA_RX = /[ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮー]/;
  const ATTACH_TRAIL_RX = /^[\s,，.。!！?？;；:：、…~～\-—–)\]）】」』'"’”]+/;
  const PAUSE_PUNCT_RX = /[,，、;；:：…—–!！?？.。]/;

  function tokenizeLineForPseudoWords(text) {
    const str = String(text || '').trim();
    if (!str) return [];

    const tokens = [];
    let i = 0;
    while (i < str.length) {
      const ch = str[i];

      // Leading punctuation/whitespace before first token
      if (/\s/.test(ch)) {
        if (tokens.length > 0 && !/\s$/.test(tokens[tokens.length - 1])) {
          tokens[tokens.length - 1] += ' ';
        }
        i++;
        continue;
      }

      if (CJK_CHAR_RX.test(ch)) {
        let tok = ch;
        i++;
        // Attach immediate trailing punctuation or space to this character token
        const rest = str.slice(i);
        const m = ATTACH_TRAIL_RX.exec(rest);
        if (m) {
          // Collapse multi-space to single space
          tok += m[0].replace(/\s+/g, ' ');
          i += m[0].length;
        }
        tokens.push(tok);
      } else if (/[A-Za-z0-9\u00c0-\u024f\u0400-\u04ff]/.test(ch)) {
        let j = i + 1;
        while (j < str.length && /[A-Za-z0-9\u00c0-\u024f\u0400-\u04ff'’\-]/.test(str[j])) {
          j++;
        }
        let tok = str.slice(i, j);
        i = j;
        const rest = str.slice(i);
        const m = ATTACH_TRAIL_RX.exec(rest);
        if (m) {
          tok += m[0].replace(/\s+/g, ' ');
          i += m[0].length;
        }
        tokens.push(tok);
      } else {
        // Standalone opening bracket/symbol: attach to next token or merge with prev
        let j = i + 1;
        while (j < str.length && !/\s/.test(str[j]) && !CJK_CHAR_RX.test(str[j]) && !/[A-Za-z0-9\u00c0-\u024f\u0400-\u04ff]/.test(str[j])) {
          j++;
        }
        const sym = str.slice(i, j);
        i = j;
        if (i < str.length && !/\s/.test(str[i])) {
          // Prepend to upcoming token by peeking next iteration cleanly
          // Emit as prefix on next token
          if (CJK_CHAR_RX.test(str[i])) {
            let tok = sym + str[i];
            i++;
            const m = ATTACH_TRAIL_RX.exec(str.slice(i));
            if (m) {
              tok += m[0].replace(/\s+/g, ' ');
              i += m[0].length;
            }
            tokens.push(tok);
          } else {
            let k = i;
            while (k < str.length && /[A-Za-z0-9\u00c0-\u024f\u0400-\u04ff'’\-]/.test(str[k])) k++;
            let tok = sym + str.slice(i, k);
            i = k;
            const m = ATTACH_TRAIL_RX.exec(str.slice(i));
            if (m) {
              tok += m[0].replace(/\s+/g, ' ');
              i += m[0].length;
            }
            tokens.push(tok);
          }
        } else if (tokens.length > 0) {
          tokens[tokens.length - 1] += sym;
        } else {
          tokens.push(sym);
        }
      }
    }

    if (tokens.length > 0) {
      tokens[tokens.length - 1] = tokens[tokens.length - 1].replace(/\s+$/, '');
    }
    return tokens.filter((t) => t.length > 0);
  }

  function tokenWeight(tok) {
    const clean = tok.trim();
    if (!clean) return 0.3;
    let w = 0;
    if (CJK_CHAR_RX.test(clean)) {
      for (const ch of clean) {
        if (SMALL_KANA_RX.test(ch)) w += 0.55;
        else if (CJK_CHAR_RX.test(ch)) w += 1.0;
        else if (PAUSE_PUNCT_RX.test(ch)) w += 0.35;
      }
    } else {
      const letters = (clean.match(/[A-Za-z0-9\u00c0-\u024f\u0400-\u04ff]/g) || []).length;
      w = letters > 0 ? Math.max(0.75, Math.min(3.4, letters * 0.32 + 0.25)) : 0.5;
      if (PAUSE_PUNCT_RX.test(clean)) w += 0.35;
    }
    if (/\s$/.test(tok)) w += 0.1;
    return Math.max(0.35, w);
  }

  /**
   * Populates estimated word timings on synced plain-LRC lines that lack real word timings.
   * Explicitly marks `parsed.isWordByWord = false` (if it wasn't originally real word-by-word)
   * while setting `parsed.hasWords = true` so both main UI and desktop lyrics smoothly sweep.
   * Long instrumental interludes and song endings are strictly clamped so lines never crawl.
   */
  function applyPseudoWordTimings(parsed, trackDurationSec = 0) {
    if (!parsed || !parsed.synced || !Array.isArray(parsed.lines) || !parsed.lines.length) {
      return parsed;
    }

    const lines = parsed.lines;
    const originallyWordByWord = !!parsed.isWordByWord;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (typeof line.time !== 'number' || line.time < 0) continue;

      // Never overwrite real word timings!
      if (Array.isArray(line.words) && line.words.length >= 1 && !line.isEstimatedWords) {
        if (line.isWordByWord === undefined) line.isWordByWord = true;
        continue;
      }

      const tokens = tokenizeLineForPseudoWords(line.text);
      if (!tokens.length) continue;

      const weights = tokens.map(tokenWeight);
      const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;

      const nextLine = lines[i + 1];
      let rawGap;
      if (nextLine && typeof nextLine.time === 'number' && nextLine.time > line.time) {
        rawGap = nextLine.time - line.time;
      } else if (trackDurationSec > line.time + 0.4) {
        rawGap = trackDurationSec - line.time;
      } else {
        rawGap = Math.min(8.0, Math.max(2.2, totalWeight * 0.42 + 0.6));
      }

      if (typeof line.endTime === 'number' && line.endTime > line.time + 0.15) {
        rawGap = Math.min(rawGap, line.endTime - line.time);
      }

      // Clamp singing duration tightly for long instrumental interludes / trailing outros!
      const naturalCeiling = Math.min(10.5, Math.max(1.8, totalWeight * 0.54 + 0.75));
      const breathMargin = rawGap > 0.7 ? Math.min(0.18, rawGap * 0.06) : 0;
      const availGap = Math.max(0.25, rawGap - breathMargin);
      const lineDur = Math.max(0.25, Math.min(availGap, naturalCeiling));

      const words = [];
      let cursor = line.time;
      for (let k = 0; k < tokens.length; k++) {
        const wDur = Math.max(0.04, (weights[k] / totalWeight) * lineDur);
        const start = cursor;
        const end = k === tokens.length - 1
          ? Math.max(start + 0.04, line.time + lineDur)
          : Math.min(line.time + lineDur, start + wDur);
        words.push({
          start: Math.round(start * 1000) / 1000,
          end: Math.round(end * 1000) / 1000,
          text: tokens[k],
        });
        cursor = end;
      }

      line.words = words;
      line.endTime = Math.round((line.time + lineDur) * 1000) / 1000;
      line.isWordByWord = false;
      line.isEstimatedWords = true;
    }

    parsed.isWordByWord = originallyWordByWord;
    parsed.hasWords = lines.some((l) => Array.isArray(l.words) && l.words.length >= 1);
    return parsed;
  }

  // ==================== Zero-Config Local Semantic Analysis (Chorus / Pace / Long-Note / Interlude) ====================
  const CREDIT_LINE_RX = /^(?:作词|作曲|编曲|演唱|制作|混音|母带|监制|和声|吉他|贝斯|鼓|弦乐|词|曲|编|lyricist|composer|arranger|producer|mixed\s*by|mastered\s*by)\s*[:：]/i;

  function normalizeChorusText(text) {
    const s = String(text || '').trim();
    if (!s || CREDIT_LINE_RX.test(s)) return '';
    return s
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\(\[（【「『][^)\]）】」』]*[\)\]）】」』]/g, '')
      .replace(/[\s\-~～—–_·・:;'"!?！？.,。、/\\|<>＜＞♪♫★☆]+/g, '');
  }

  function countSemanticUnits(text) {
    const str = String(text || '').trim();
    if (!str) return 0;
    let units = 0;
    let latinRun = 0;
    for (const ch of str) {
      if (CJK_CHAR_RX.test(ch)) {
        if (latinRun > 0) {
          units += Math.max(1, latinRun * 0.34);
          latinRun = 0;
        }
        units += SMALL_KANA_RX.test(ch) ? 0.55 : 1.0;
      } else if (/[A-Za-z0-9\u00c0-\u024f\u0400-\u04ff]/.test(ch)) {
        latinRun++;
      } else if (latinRun > 0) {
        units += Math.max(1, latinRun * 0.34);
        latinRun = 0;
      }
    }
    if (latinRun > 0) units += Math.max(1, latinRun * 0.34);
    return Math.max(1, units);
  }

  function quantileSorted(sortedArr, q) {
    if (!sortedArr.length) return 0;
    const pos = Math.max(0, Math.min(sortedArr.length - 1, q * (sortedArr.length - 1)));
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? sortedArr[lo] : sortedArr[lo] + (sortedArr[hi] - sortedArr[lo]) * (pos - lo);
  }

  function bridgeChorusRuns(flags, lines) {
    const n = flags.length;
    for (let i = 1; i < n - 1; i++) {
      if (!flags[i] && flags[i - 1] && flags[i + 1]) {
        const gapPrev = lines[i - 1]?.gapAfterSec || 0;
        const gapCur = lines[i]?.gapAfterSec || 0;
        if (gapPrev <= 3.2 && gapCur <= 3.2) {
          flags[i] = true;
        }
      }
    }
    return flags;
  }

  // ==================== Unified Audio-Dominant Reward/Penalty Chorus Engine (v4) ====================
  const FILLER_VOCAL_RX = /^(?:(?:oh+|ah+|eh+|uh+|ooh+|aah+|la+|na+|da+|ba+|ha+|hey+|yeah+|yay+|woo+|whoa+|hmm+|mm+|sha+|ya+|wow+|ら+|ラ+|あ+|お+|う+|ん+)[\s\-~～!！?？.,。、]*)+$/i;

  function normalizeAudioProfileInput(audioInput, durationHint = 0) {
    if (!audioInput) return null;
    // Accept legacy raw array / Float32Array waveform directly
    if (Array.isArray(audioInput) || ArrayBuffer.isView(audioInput)) {
      if (audioInput.length < 16) return null;
      const rms = new Float32Array(audioInput.length);
      let maxV = 0;
      for (let i = 0; i < audioInput.length; i++) {
        const v = Math.abs(Number(audioInput[i]) || 0);
        rms[i] = v;
        if (v > maxV) maxV = v;
      }
      if (maxV > 1.001) {
        for (let i = 0; i < rms.length; i++) rms[i] = Math.min(1, rms[i] / maxV);
      }
      return { rms, spec: null, duration: Number(durationHint) || 0 };
    }
    if (typeof audioInput === 'object') {
      const rawRms = audioInput.rms || audioInput.waveform || null;
      let rms = null;
      if (rawRms && rawRms.length >= 16) {
        rms = rawRms instanceof Float32Array ? rawRms : Float32Array.from(rawRms, (v) => Math.abs(Number(v) || 0));
      }
      const sp = audioInput.spec;
      const hasValidSpec = !!(sp && sp.b0 && sp.b1 && sp.b2 && sp.b3 && sp.b0.length >= 6);
      if (!rms && !hasValidSpec) return null;
      return {
        rms,
        spec: hasValidSpec ? {
          stepSec: Number(sp.stepSec) || 0.5,
          frames: sp.b0.length,
          b0: sp.b0,
          b1: sp.b1,
          b2: sp.b2,
          b3: sp.b3,
        } : null,
        duration: Number(audioInput.duration) || Number(durationHint) || 0,
      };
    }
    return null;
  }

  function resampleCurveRange(arr, dur, t0, t1, outLen) {
    const out = new Float32Array(outLen);
    if (!arr || !arr.length || !(dur > 0)) return out;
    const len = arr.length;
    const span = Math.max(0.25, t1 - t0);
    for (let k = 0; k < outLen; k++) {
      const t = t0 + (outLen > 1 ? (k / (outLen - 1)) * span : span * 0.5);
      const pos = Math.max(0, Math.min(len - 1, (t / dur) * (len - 1)));
      const lo = Math.floor(pos);
      const hi = Math.min(len - 1, lo + 1);
      const frac = pos - lo;
      out[k] = arr[lo] * (1 - frac) + arr[hi] * frac;
    }
    return out;
  }

  function resampleSpecRange(spec, t0, t1, outLen) {
    const b0 = new Float32Array(outLen);
    const b1 = new Float32Array(outLen);
    const b2 = new Float32Array(outLen);
    const b3 = new Float32Array(outLen);
    if (!spec || !spec.frames) return { b0, b1, b2, b3 };
    const step = spec.stepSec || 0.5;
    const maxIdx = spec.frames - 1;
    const span = Math.max(0.25, t1 - t0);
    for (let k = 0; k < outLen; k++) {
      const t = t0 + (outLen > 1 ? (k / (outLen - 1)) * span : span * 0.5);
      const pos = Math.max(0, Math.min(maxIdx, t / step));
      const lo = Math.floor(pos);
      const hi = Math.min(maxIdx, lo + 1);
      const frac = pos - lo;
      b0[k] = spec.b0[lo] * (1 - frac) + spec.b0[hi] * frac;
      b1[k] = spec.b1[lo] * (1 - frac) + spec.b1[hi] * frac;
      b2[k] = spec.b2[lo] * (1 - frac) + spec.b2[hi] * frac;
      b3[k] = spec.b3[lo] * (1 - frac) + spec.b3[hi] * frac;
    }
    return { b0, b1, b2, b3 };
  }

  function vecMeanStd(v) {
    const n = v.length;
    if (!n) return { mean: 0, std: 0 };
    let sum = 0;
    for (let i = 0; i < n; i++) sum += v[i];
    const mean = sum / n;
    let sq = 0;
    for (let i = 0; i < n; i++) {
      const d = v[i] - mean;
      sq += d * d;
    }
    return { mean, std: Math.sqrt(sq / n) };
  }

  function lagTolerantZncc(a, b, maxLag = 2) {
    const n = Math.min(a.length, b.length);
    if (n < 4) return 0;
    let best = -1;
    for (let lag = -maxLag; lag <= maxLag; lag++) {
      const sA = lag < 0 ? -lag : 0;
      const sB = lag > 0 ? lag : 0;
      const len = n - Math.abs(lag);
      if (len < 4) continue;
      let mA = 0;
      let mB = 0;
      for (let i = 0; i < len; i++) {
        mA += a[sA + i];
        mB += b[sB + i];
      }
      mA /= len;
      mB /= len;
      let num = 0;
      let dA = 0;
      let dB = 0;
      for (let i = 0; i < len; i++) {
        const x = a[sA + i] - mA;
        const y = b[sB + i] - mB;
        num += x * y;
        dA += x * x;
        dB += y * y;
      }
      const denom = Math.sqrt(dA * dB);
      const r = denom > 1e-6 ? num / denom : 0;
      if (r > best) best = r;
    }
    return Math.max(0, best);
  }

  function buildSpecWindowFeature(spec, t0, t1, steps = 16) {
    const sp = resampleSpecRange(spec, t0, t1, steps);
    const shares = new Float32Array(steps * 4);
    const viCurve = new Float32Array(steps);
    let brMean = 0;
    let vocMean = 0;
    for (let k = 0; k < steps; k++) {
      const b0 = sp.b0[k], b1 = sp.b1[k], b2 = sp.b2[k], b3 = sp.b3[k];
      const tot = b0 + b1 + b2 + b3 + 1e-5;
      shares[k * 4 + 0] = b0 / tot;
      shares[k * 4 + 1] = b1 / tot;
      shares[k * 4 + 2] = b2 / tot;
      shares[k * 4 + 3] = b3 / tot;
      viCurve[k] = b2 / (b0 + b1 + 0.08);
      brMean += (b2 * 0.42 + b3 * 0.58) / tot;
      vocMean += (b2 * 0.65 + b3 * 0.35);
    }
    const evoStd = (vecMeanStd(sp.b2).std + vecMeanStd(sp.b3).std + vecMeanStd(sp.b0).std) / 3;
    return {
      steps,
      b0: sp.b0,
      b1: sp.b1,
      b2: sp.b2,
      b3: sp.b3,
      shares,
      viCurve,
      brightMean: brMean / steps,
      vocalMean: vocMean / steps,
      evoStd,
    };
  }

  function compute4BandSpectralSimilarityRaw(fA, fB, trackBrightDyn, trackVocalDyn) {
    if (!fA || !fB) return 0;
    const M = fA.steps;
    const maxLag = 2;

    // 1. Composition trajectory cosine similarity (captures vocal/instrument/cymbal spectral balance!)
    let bestCompCos = 0;
    for (let lag = -maxLag; lag <= maxLag; lag++) {
      const sA = lag < 0 ? -lag : 0;
      const sB = lag > 0 ? lag : 0;
      const len = M - Math.abs(lag);
      if (len < 4) continue;
      let dot = 0;
      let nA = 0;
      let nB = 0;
      for (let i = 0; i < len; i++) {
        const oA = (sA + i) * 4;
        const oB = (sB + i) * 4;
        for (let c = 0; c < 4; c++) {
          const x = fA.shares[oA + c];
          const y = fB.shares[oB + c];
          dot += x * y;
          nA += x * x;
          nB += y * y;
        }
      }
      const cos = (nA > 1e-6 && nB > 1e-6) ? dot / Math.sqrt(nA * nB) : 0;
      if (cos > bestCompCos) bestCompCos = cos;
    }
    // Sharpen cosine in [0.84, 1.0] into discriminative [0, 1] since 4 positive shares are naturally aligned
    const compScore = Math.max(0, Math.min(1, (bestCompCos - 0.84) / 0.16));

    // 2. Band-wise temporal evolution correlation (vocal & instrument energy phrasing over the section!)
    const rB0 = lagTolerantZncc(fA.b0, fB.b0, maxLag);
    const rB1 = lagTolerantZncc(fA.b1, fB.b1, maxLag);
    const rB2 = lagTolerantZncc(fA.b2, fB.b2, maxLag);
    const rB3 = lagTolerantZncc(fA.b3, fB.b3, maxLag);
    const rVi = lagTolerantZncc(fA.viCurve, fB.viCurve, maxLag);
    // Emphasize core vocal (B2), high brilliance/cymbals (B3), and vocal/instrument balance curve
    const evoScore = rB0 * 0.12 + rB1 * 0.14 + rB2 * 0.28 + rB3 * 0.26 + rVi * 0.20;

    // 3. Spectral brightness & vocal-share closeness (prevents dark verse matching bright chorus!)
    const brightCloseness = Math.max(0, 1 - Math.abs(fA.brightMean - fB.brightMean) / Math.max(0.06, trackBrightDyn || 0.12));
    const vocalCloseness = Math.max(0, 1 - Math.abs(fA.vocalMean - fB.vocalMean) / Math.max(0.08, trackVocalDyn || 0.14));
    const levelScore = brightCloseness * 0.55 + vocalCloseness * 0.45;

    // Adaptive blend: when sections have real temporal variation use shape+composition, when flat emphasize composition+level
    const avgStd = (fA.evoStd + fB.evoStd) * 0.5;
    const evoWeight = Math.max(0.18, Math.min(0.48, (avgStd - 0.015) / 0.09 * 0.48));
    const rem = 1 - evoWeight;
    return compScore * (rem * 0.58) + levelScore * (rem * 0.42) + evoScore * evoWeight;
  }

  function compute4BandSpectralSimilarity(secA, secB) {
    return compute4BandSpectralSimilarityRaw(secA.specFeat, secB.specFeat, secA._trackBrightDyn, secA._trackVocalDyn);
  }

  function computeRmsSimilarityRaw(vA, meanA, stdA, vB, meanB, stdB, rmsDyn) {
    if (!vA || !vB) return 0;
    const levelSim = Math.max(0, 1 - Math.abs(meanA - meanB) / Math.max(0.14, rmsDyn || 0.25));
    const zncc = lagTolerantZncc(vA, vB, 2);
    const minStd = Math.min(stdA, stdB);
    const shapeW = Math.max(0.20, Math.min(0.68, (minStd - 0.012) / 0.06 * 0.68));
    return zncc * shapeW + levelSim * (1 - shapeW);
  }

  function computeRmsSimilarity(secA, secB, rmsDyn) {
    return computeRmsSimilarityRaw(secA.rmsVec, secA.rmsMean, secA.rmsStd, secB.rmsVec, secB.rmsMean, secB.rmsStd, rmsDyn);
  }

  function computeSubWindowAudioSimilarity(shortSec, longSec, audioProfile, dur, hasRms, hasSpec, specSimW, rmsDyn) {
    const winSpan = shortSec.spanSec;
    const slack = longSec.spanSec - winSpan;
    if (winSpan < 6.0 || slack < 1.5) return 0;
    const positions = 5;
    let best = 0;
    for (let p = 0; p < positions; p++) {
      const wStart = longSec.tStart + (slack * p) / (positions - 1);
      const wEnd = wStart + winSpan;
      let sRms = 0;
      let sSpec = 0;
      if (hasRms && shortSec.rmsVec) {
        const wVec = resampleCurveRange(audioProfile.rms, dur, wStart, wEnd, 24);
        const wMs = vecMeanStd(wVec);
        sRms = computeRmsSimilarityRaw(shortSec.rmsVec, shortSec.rmsMean, shortSec.rmsStd, wVec, wMs.mean, wMs.std, rmsDyn);
      }
      if (hasSpec && shortSec.specFeat) {
        const wFeat = buildSpecWindowFeature(audioProfile.spec, wStart, wEnd, 16);
        sSpec = compute4BandSpectralSimilarityRaw(shortSec.specFeat, wFeat, shortSec._trackBrightDyn, shortSec._trackVocalDyn);
      }
      const sim = (specSimW * sSpec + (1 - specSimW) * sRms) * 0.96;
      if (sim > best) best = sim;
    }
    return best;
  }

  function lineTextSimilar(a, b) {
    if (!a || !b || a.length < 3 || b.length < 3) return false;
    if (a === b) return true;
    const minL = Math.min(a.length, b.length);
    const maxL = Math.max(a.length, b.length);
    if (minL / maxL < 0.70) return false;
    return diceSimilarity(a, b) >= 0.80;
  }

  function computeSectionTextSimilarity(secA, secB, norms) {
    const lenA = secA.end - secA.start + 1;
    const lenB = secB.end - secB.start + 1;
    if (lenA < 1 || lenB < 1) return { sim: 0, matchedLines: 0 };
    const ratio = Math.min(lenA, lenB) / Math.max(lenA, lenB);
    if (ratio < 0.45) return { sim: 0, matchedLines: 0 };

    // Order-tolerant best match per line (handles minor 1-line ad-lib/variation)
    const usedB = new Set();
    let totalSim = 0;
    let matchedLines = 0;
    let validA = 0;
    for (let i = secA.start; i <= secA.end; i++) {
      const na = norms[i];
      if (!na || na.length < 3) continue;
      validA++;
      let bestJ = -1;
      let bestS = 0;
      for (let j = secB.start; j <= secB.end; j++) {
        if (usedB.has(j)) continue;
        const nb = norms[j];
        if (!nb || nb.length < 3) continue;
        const s = na === nb ? 1 : (Math.min(na.length, nb.length) / Math.max(na.length, nb.length) >= 0.68 ? diceSimilarity(na, nb) : 0);
        if (s > bestS) {
          bestS = s;
          bestJ = j;
        }
      }
      if (bestJ >= 0 && bestS >= 0.76) {
        usedB.add(bestJ);
        totalSim += bestS;
        matchedLines++;
      }
    }
    const denom = Math.max(1, Math.min(validA || lenA, lenB));
    return { sim: totalSim / denom, matchedLines };
  }

  function extractTitleHookTokens(trackTitle) {
    const raw = String(trackTitle || '').trim();
    if (!raw) return [];
    const cleaned = cleanSearchQuery(raw, '').title || raw;
    const compact = normalizeChorusText(cleaned);
    const out = [];
    if (compact.length >= 2) out.push(compact);
    // Also split English / spaced phrases if full title has sub-phrases
    const parts = cleaned
      .normalize('NFKC')
      .toLowerCase()
      .split(/[\s\-~～—–/\\|·・:：]+/)
      .map((p) => normalizeChorusText(p))
      .filter((p) => (CJK_CHAR_RX.test(p) ? p.length >= 2 : p.length >= 4));
    for (const p of parts) {
      if (!out.includes(p)) out.push(p);
    }
    return out;
  }

  function detectTextRepeatBoundaries(norms) {
    const n = norms.length;
    const mask = new Array(n).fill(false);
    const boundaryStarts = new Set();
    if (n < 5) return { mask, boundaryStarts };

    const minGap = n >= 12 ? 4 : 3;
    for (let i = 0; i < n - 1; i++) {
      if (!norms[i] || norms[i].length < 3) continue;
      for (let j = i + minGap; j < n; j++) {
        if (!lineTextSimilar(norms[i], norms[j])) continue;
        // Skip interior offsets of an already-discovered maximal repeated run!
        if (i > 0 && j > 0 && lineTextSimilar(norms[i - 1], norms[j - 1])) continue;
        let run = 1;
        while (i + run < j && j + run < n && lineTextSimilar(norms[i + run], norms[j + run])) {
          run++;
        }
        if (run >= 2) {
          boundaryStarts.add(i);
          boundaryStarts.add(j);
          if (i + run < n) boundaryStarts.add(i + run);
          if (j + run < n) boundaryStarts.add(j + run);
          for (let k = 0; k < run; k++) {
            mask[i + k] = true;
            mask[j + k] = true;
          }
        }
      }
    }
    return { mask, boundaryStarts };
  }

  /**
   * Unified Audio-Dominant Reward/Penalty Chorus Engine:
   *  1. Segments lyrics into coherent musical sections (pauses + audio intensity/brightness jumps + repetition edges)
   *  2. Extracts per-section RMS loudness + 4-band spectral composition (Bass/Body/Vocal/High) + self-similarity matrices
   *  3. Scores every section on ONE transparent reward/penalty rubric where Audio Signals dominate (~65%) and
   *     Lyrics Recurrence / Title Hook act as sufficient secondary boosters (~35%) + 落ちサビ quiet-chorus protection
   *  4. Applies absolute floor, relative Pre-Chorus elimination, and coverage cap (<= 55%)
   */
  function evaluateChorusByScoring(parsed, audioInput = null, options = {}) {
    if (!parsed || !parsed.synced || !Array.isArray(parsed.lines) || parsed.lines.length < 4) {
      return { changed: false, hasChorus: !!parsed?.hasChorus, method: parsed?.chorusMethod || 'none', debug: null };
    }
    const lines = parsed.lines;
    const n = lines.length;

    // Ground truth: human-authored TTML songPart="Chorus" is never overwritten!
    const hasExplicitTtml = !!parsed._hasExplicitSongPartChorus
      || lines.some((l) => l.songPart && /chorus|refrain|hook/i.test(l.songPart));
    if (hasExplicitTtml) {
      parsed._hasExplicitSongPartChorus = true;
      let hasCh = false;
      for (let i = 0; i < n; i++) {
        const isCh = !!(lines[i].songPart && /chorus|refrain|hook/i.test(lines[i].songPart));
        lines[i].isChorus = isCh;
        if (isCh) hasCh = true;
      }
      parsed.hasChorus = hasCh;
      parsed.chorusMethod = 'ttml';
      return { changed: false, hasChorus: hasCh, method: 'ttml', debug: { method: 'ttml', sections: [] } };
    }

    const offsetSec = Number(options?.offsetSec) || 0;
    const trackTitle = String(options?.trackTitle || parsed._trackTitle || '');
    const norms = lines.map((l) => normalizeChorusText(l.text));
    const isCredit = lines.map((l) => CREDIT_LINE_RX.test(String(l.text || '').trim()));
    const audioProfile = normalizeAudioProfileInput(audioInput, options?.trackDurationSec || parsed.durationSec);

    const dur = Math.max(
      Number(options?.trackDurationSec) || 0,
      Number(audioProfile?.duration) || 0,
      Number(parsed.durationSec) || 0,
      (lines[n - 1]?.vocalEnd || lines[n - 1]?.time || 0) + 4
    );

    const hasRms = !!(audioProfile?.rms && audioProfile.rms.length >= 16 && dur >= 12);
    const hasSpec = !!(audioProfile?.spec && audioProfile.spec.frames >= 6 && dur >= 12);
    const hasAudio = hasRms || hasSpec;

    // Compute typical start-to-start line cadence so plain LRC lines before an interlude
    // don't bleed estimated vocalEnd into the silent pause and hide the true phrase break!
    const startIntervals = [];
    for (let i = 0; i < n - 1; i++) {
      if (!isCredit[i] && !isCredit[i + 1]) {
        const dt = (Number(lines[i + 1].time) || 0) - (Number(lines[i].time) || 0);
        if (dt > 0.2 && dt < 20) startIntervals.push(dt);
      }
    }
    startIntervals.sort((a, b) => a - b);
    const medianStartInterval = startIntervals.length ? quantileSorted(startIntervals, 0.50) : 4.2;

    const effVocalEnd = new Float32Array(n);
    const effGapAfter = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t0 = Math.max(0, Number(lines[i].time) || 0);
      let vEnd = Math.max(t0 + 0.45, Number(lines[i].vocalEnd) || (t0 + 2.4));
      const nextT = (i < n - 1 && typeof lines[i + 1].time === 'number') ? lines[i + 1].time : 0;
      const isEstEnd = !lines[i].isWordByWord || !!lines[i].isEstimatedWords;
      const coreCap = Math.min(4.2, Math.max(2.6, medianStartInterval * 0.95));
      if (isEstEnd) {
        if (nextT > t0) {
          const startGap = nextT - t0;
          if (startGap >= Math.max(5.5, medianStartInterval * 1.45)) {
            vEnd = Math.min(vEnd, t0 + coreCap);
          }
        } else if (i === n - 1 && vEnd - t0 > coreCap) {
          // Final line of plain LRC shouldn't bleed into the quiet outro tail either!
          vEnd = t0 + coreCap;
        }
      }
      effVocalEnd[i] = vEnd;
      effGapAfter[i] = (nextT > vEnd) ? Math.max(Number(lines[i].gapAfterSec) || 0, nextT - vEnd) : (Number(lines[i].gapAfterSec) || 0);
    }

    // 1. Sample per-line RMS & 4-band spectral intensity (aligned with lyric offset!)
    const lineRms = new Float32Array(n);
    const lineBright = new Float32Array(n);
    const lineVocal = new Float32Array(n);
    const lineSpecFull = new Float32Array(n);

    if (hasAudio) {
      for (let i = 0; i < n; i++) {
        const t0 = Math.max(0, (Number(lines[i].time) || 0) + offsetSec);
        const t1 = Math.max(t0 + 0.45, effVocalEnd[i] + offsetSec);
        if (hasRms) {
          const rVec = resampleCurveRange(audioProfile.rms, dur, t0, t1, 8);
          lineRms[i] = vecMeanStd(rVec).mean;
        }
        if (hasSpec) {
          const sp = resampleSpecRange(audioProfile.spec, t0, t1, 6);
          let brSum = 0;
          let vocSum = 0;
          let fullSum = 0;
          for (let k = 0; k < 6; k++) {
            const b0 = sp.b0[k], b1 = sp.b1[k], b2 = sp.b2[k], b3 = sp.b3[k];
            const tot = b0 + b1 + b2 + b3 + 1e-5;
            brSum += (b2 * 0.42 + b3 * 0.58) / tot;
            vocSum += (b2 * 0.65 + b3 * 0.35);
            fullSum += (b0 * 0.20 + b1 * 0.20 + b2 * 0.30 + b3 * 0.30);
          }
          lineBright[i] = brSum / 6;
          lineVocal[i] = vocSum / 6;
          lineSpecFull[i] = fullSum / 6;
        }
      }
    }

    // Track-level dynamic ranges (non-credit singing lines)
    const singingRmsVals = [];
    const singingBrightVals = [];
    const singingVocalVals = [];
    const singingFullVals = [];
    for (let i = 0; i < n; i++) {
      if (isCredit[i]) continue;
      if (hasRms) singingRmsVals.push(lineRms[i]);
      if (hasSpec) {
        singingBrightVals.push(lineBright[i]);
        singingVocalVals.push(lineVocal[i]);
        singingFullVals.push(lineSpecFull[i]);
      }
    }
    singingRmsVals.sort((a, b) => a - b);
    singingBrightVals.sort((a, b) => a - b);
    singingVocalVals.sort((a, b) => a - b);
    singingFullVals.sort((a, b) => a - b);

    const rmsP20 = quantileSorted(singingRmsVals, 0.20);
    const rmsP90 = quantileSorted(singingRmsVals, 0.90);
    const rmsDyn = Math.max(0, rmsP90 - rmsP20);

    const brP20 = quantileSorted(singingBrightVals, 0.20);
    const brP90 = quantileSorted(singingBrightVals, 0.90);
    const brightDyn = Math.max(0, brP90 - brP20);

    const vocP20 = quantileSorted(singingVocalVals, 0.20);
    const vocP90 = quantileSorted(singingVocalVals, 0.90);
    const vocalDyn = Math.max(0, vocP90 - vocP20);

    const fullP20 = quantileSorted(singingFullVals, 0.20);
    const fullP90 = quantileSorted(singingFullVals, 0.90);
    const fullDyn = Math.max(0, fullP90 - fullP20);

    // Adaptive compression weight: when RMS is brickwalled flat (rmsDyn < 0.14), smoothly shift
    // intensity & jump evaluation onto 4-band vocal/high spectral brightness + fullness!
    let rmsWeight = 0;
    let specWeight = 0;
    if (hasRms && hasSpec) {
      if (rmsDyn < 0.045) {
        rmsWeight = 0.10;
        specWeight = 0.90;
      } else if (rmsDyn < 0.14) {
        rmsWeight = 0.10 + ((rmsDyn - 0.045) / 0.095) * 0.58;
        specWeight = 1 - rmsWeight;
      } else {
        rmsWeight = 0.68;
        specWeight = 0.32;
      }
    } else if (hasRms) {
      rmsWeight = 1.0;
    } else if (hasSpec) {
      specWeight = 1.0;
    }

    const effectiveAudioContrast = hasAudio
      ? (rmsWeight * (rmsDyn >= 0.04 ? 1 : rmsDyn / 0.04) + specWeight * ((brightDyn >= 0.025 || vocalDyn >= 0.05) ? 1 : 0.2))
      : 0;
    const audioUsable = hasAudio && effectiveAudioContrast >= 0.35;

    // Composite normalized per-line audio intensity [0, 1] for boundary detection & display
    const lineIntensity = new Float32Array(n);
    if (audioUsable) {
      for (let i = 0; i < n; i++) {
        const rN = (hasRms && rmsDyn > 0.02)
          ? Math.max(0, Math.min(1, (lineRms[i] - rmsP20) / rmsDyn))
          : 0.5;
        let sN = 0.5;
        if (hasSpec) {
          const bN = brightDyn > 0.015 ? Math.max(0, Math.min(1, (lineBright[i] - brP20) / brightDyn)) : 0.5;
          const vN = vocalDyn > 0.025 ? Math.max(0, Math.min(1, (lineVocal[i] - vocP20) / vocalDyn)) : 0.5;
          const fN = fullDyn > 0.025 ? Math.max(0, Math.min(1, (lineSpecFull[i] - fullP20) / fullDyn)) : 0.5;
          sN = bN * 0.45 + vN * 0.35 + fN * 0.20;
        }
        lineIntensity[i] = rmsWeight * rN + specWeight * sN;
        lines[i].audioEnergy = Math.round(lineIntensity[i] * 1000) / 1000;
      }
    }

    // 2. Section Segmentation (adaptive pause threshold + audio intensity jumps + text repetition edges)
    const { mask: textRepeatMask, boundaryStarts } = detectTextRepeatBoundaries(norms);
    parsed._textRepeatMask = textRepeatMask;

    // Adaptive phrase-gap threshold: slow ballads naturally breathe 2-3s between lines,
    // so scale section-break pause threshold to median singing gap (clamped 2.4s..5.5s)!
    const singingGaps = [];
    for (let i = 0; i < n - 1; i++) {
      if (!isCredit[i] && !isCredit[i + 1]) singingGaps.push(effGapAfter[i]);
    }
    singingGaps.sort((a, b) => a - b);
    const medianGap = quantileSorted(singingGaps, 0.50);
    const sectionGapThresh = Math.max(2.4, Math.min(5.5, medianGap * 1.9 + 0.9));

    const splitBefore = new Array(n).fill(false);
    splitBefore[0] = true;

    for (let i = 1; i < n; i++) {
      // Credit boundary
      if (isCredit[i] !== isCredit[i - 1]) {
        splitBefore[i] = true;
        continue;
      }
      if (isCredit[i]) continue;

      // Hard pause / interlude boundary
      const prevGap = effGapAfter[i - 1];
      if (prevGap >= sectionGapThresh) {
        splitBefore[i] = true;
        continue;
      }

      // Text repetition run start/end boundary:
      // In audio-dominant mode, NEVER chop an unbroken, flat-energy chorus phrase just because
      // a 1-2 line suffix or mid-line changed lyrics! Only honor text boundary when supported by
      // a real musical breath OR a noticeable energy/brightness step!
      if (boundaryStarts.has(i)) {
        if (!audioUsable) {
          splitBefore[i] = true;
          continue;
        }
        const breathThresh = Math.max(1.3, Math.min(2.6, medianGap * 1.15 + 0.35));
        const localDiff = Math.abs(lineIntensity[i] - lineIntensity[i - 1]);
        const winBack = i >= 2 ? (lineIntensity[i - 2] + lineIntensity[i - 1]) * 0.5 : lineIntensity[i - 1];
        const winFwd = i <= n - 2 ? (lineIntensity[i] + lineIntensity[i + 1]) * 0.5 : lineIntensity[i];
        const winDiff = Math.abs(winFwd - winBack);
        if (prevGap >= breathThresh || localDiff >= 0.16 || winDiff >= 0.18) {
          splitBefore[i] = true;
          continue;
        }
      }

      // Audio energy / spectral brightness step-jump (separates Pre-Chorus -> Chorus drop!)
      // Guard: never double-split right after a fresh boundary (prevents orphaning the opening line of a chorus!),
      // and never orphan the closing line right before an upcoming phrase pause!
      const nextGap = effGapAfter[i];
      if (audioUsable && !splitBefore[i - 1] && i >= 2 && i <= n - 2 && nextGap < sectionGapThresh * 0.85) {
        const backAvg = (lineIntensity[i - 2] + lineIntensity[i - 1]) * 0.5;
        const fwdAvg = (lineIntensity[i] + lineIntensity[i + 1]) * 0.5;
        const jump = fwdAvg - backAvg;
        const localStep = lineIntensity[i] - lineIntensity[i - 1];
        if ((jump >= 0.24 && localStep >= 0.16) || (jump <= -0.26 && localStep <= -0.18)) {
          splitBefore[i] = true;
        }
      }
    }

    // Build initial raw sections & subdivide overly long unbroken blocks (> 9 lines)
    let rawSections = [];
    let curStart = 0;
    for (let i = 1; i <= n; i++) {
      if (i === n || splitBefore[i]) {
        rawSections.push({ start: curStart, end: i - 1 });
        curStart = i;
      }
    }

    // Coalesce accidental 1-line (or <5.2s) fragments into an adjacent same-energy phrase!
    // Prevents chopping a 1-line varied chorus tail or 1-line hook right off a continuous chorus.
    const secMeanInt = (sec) => {
      let s = 0;
      const cnt = sec.end - sec.start + 1;
      for (let i = sec.start; i <= sec.end; i++) s += lineIntensity[i];
      return cnt > 0 ? s / cnt : 0.5;
    };
    const secSpan = (sec) => Math.max(0.5, effVocalEnd[sec.end] - (Number(lines[sec.start].time) || 0));

    let coalesced = rawSections.map((s) => ({ ...s }));
    let mergedAny = true;
    while (mergedAny && coalesced.length > 1) {
      mergedAny = false;
      for (let idx = 0; idx < coalesced.length; idx++) {
        const cur = coalesced[idx];
        const curLen = cur.end - cur.start + 1;
        if (isCredit[cur.start]) continue;
        const isShortFrag = curLen === 1 || (audioUsable && curLen === 2 && secSpan(cur) < 5.0);
        if (!isShortFrag) continue;

        const prev = idx > 0 ? coalesced[idx - 1] : null;
        const next = idx < coalesced.length - 1 ? coalesced[idx + 1] : null;
        const curInt = audioUsable ? secMeanInt(cur) : 0.5;
        const maxMergeGap = Math.min(2.4, sectionGapThresh * 0.78);

        let canPrev = false;
        let diffPrev = 99;
        if (prev && !isCredit[prev.end]) {
          const gapP = effGapAfter[prev.end];
          const prevLen = prev.end - prev.start + 1;
          const prevInt = audioUsable ? secMeanInt(prev) : 0.5;
          diffPrev = audioUsable ? Math.abs(curInt - prevInt) : 0;
          const textOk = audioUsable || !boundaryStarts.has(cur.start);
          if (gapP < maxMergeGap && prevLen + curLen <= 8 && diffPrev < 0.22 && textOk) {
            canPrev = true;
          }
        }

        let canNext = false;
        let diffNext = 99;
        if (next && !isCredit[next.start]) {
          const gapN = effGapAfter[cur.end];
          const nextLen = next.end - next.start + 1;
          const nextInt = audioUsable ? secMeanInt(next) : 0.5;
          diffNext = audioUsable ? Math.abs(curInt - nextInt) : 0;
          const textOk = audioUsable || !boundaryStarts.has(next.start);
          if (gapN < maxMergeGap && nextLen + curLen <= 8 && diffNext < 0.22 && textOk) {
            canNext = true;
          }
        }

        if (canPrev || canNext) {
          // Pick closer-energy & smaller-gap neighbor
          const pickNext = canNext && (!canPrev || diffNext + effGapAfter[cur.end] * 0.05 < diffPrev + effGapAfter[prev.end] * 0.05);
          if (pickNext) {
            next.start = cur.start;
            coalesced.splice(idx, 1);
          } else {
            prev.end = cur.end;
            coalesced.splice(idx, 1);
          }
          mergedAny = true;
          break;
        }
      }
    }
    const mergedSections = coalesced;

    // Subdivide any huge uninterrupted block (> 9 singing lines) at best internal gap or cadence
    const sections = [];
    for (const sec of mergedSections) {
      const queue = [sec];
      while (queue.length) {
        const cur = queue.shift();
        const len = cur.end - cur.start + 1;
        if (len <= 9 || isCredit[cur.start]) {
          sections.push(cur);
          continue;
        }
        // Pick best split index in [start+3, end-2]
        let bestIdx = -1;
        let bestScore = -1;
        for (let k = cur.start + 3; k <= cur.end - 2; k++) {
          const g = Number(lines[k - 1].gapAfterSec) || 0;
          const jump = audioUsable ? Math.abs(lineIntensity[k] - lineIntensity[k - 1]) : 0;
          const centerBias = 1 - Math.abs((k - cur.start) / len - 0.5);
          const sc = g * 1.4 + jump * 2.5 + centerBias * 0.4;
          if (sc > bestScore) {
            bestScore = sc;
            bestIdx = k;
          }
        }
        if (bestIdx > cur.start) {
          queue.unshift({ start: bestIdx, end: cur.end });
          queue.unshift({ start: cur.start, end: bestIdx - 1 });
        } else {
          sections.push(cur);
        }
      }
    }

    // 3. Extract per-section audio/spectral/text features
    const titleHooks = extractTitleHookTokens(trackTitle);
    const totalSingingLines = Math.max(1, isCredit.filter((c) => !c).length);

    const secData = sections.map((sec, idx) => {
      const lineCount = sec.end - sec.start + 1;
      let creditCount = 0;
      let fillerCount = 0;
      let hasTailLong = false;
      const secNormTexts = [];
      for (let i = sec.start; i <= sec.end; i++) {
        if (isCredit[i]) creditCount++;
        const rawTxt = String(lines[i].text || '').trim();
        if (FILLER_VOCAL_RX.test(rawTxt)) fillerCount++;
        if (norms[i]) secNormTexts.push(norms[i]);
        if (Array.isArray(lines[i].words) && lines[i].words.some((w) => w.isTailLongNote)) {
          hasTailLong = true;
        }
      }
      const isCreditSec = creditCount >= Math.ceil(lineCount * 0.5);
      const isFillerSec = !isCreditSec && fillerCount >= Math.ceil(lineCount * 0.75);

      const tStart = Math.max(0, (Number(lines[sec.start].time) || 0) + offsetSec);
      const tEnd = Math.max(tStart + 0.6, effVocalEnd[sec.end] + offsetSec);
      const spanSec = Math.max(0.6, tEnd - tStart);
      const relStart = dur > 0 ? Math.max(0, Math.min(1, tStart / dur)) : 0;
      const relMid = dur > 0 ? Math.max(0, Math.min(1, ((tStart + tEnd) * 0.5) / dur)) : 0.5;
      const gapBefore = sec.start > 0 ? effGapAfter[sec.start - 1] : tStart;

      // Title hook hit check
      const joinedNorm = secNormTexts.join('');
      let hasTitleHook = false;
      for (const tok of titleHooks) {
        if (tok && joinedNorm.includes(tok)) {
          hasTitleHook = true;
          break;
        }
      }

      // Section audio & 4-band spectral fingerprints
      let rmsVec = null;
      let rmsMean = 0;
      let rmsStd = 0;
      let specFeat = null;
      let intSum = 0;

      for (let i = sec.start; i <= sec.end; i++) intSum += lineIntensity[i];
      const intNorm = audioUsable ? (intSum / lineCount) : 0.5;

      if (audioUsable && hasRms) {
        rmsVec = resampleCurveRange(audioProfile.rms, dur, tStart, tEnd, 24);
        const ms = vecMeanStd(rmsVec);
        rmsMean = ms.mean;
        rmsStd = ms.std;
      }

      if (audioUsable && hasSpec) {
        specFeat = buildSpecWindowFeature(audioProfile.spec, tStart, tEnd, 16);
      }

      return {
        idx,
        start: sec.start,
        end: sec.end,
        lineCount,
        isCreditSec,
        isFillerSec,
        hasTailLong,
        hasTitleHook,
        tStart,
        tEnd,
        spanSec,
        relStart,
        relMid,
        gapBefore,
        intNorm,
        rmsVec,
        rmsMean,
        rmsStd,
        specFeat,
        _trackBrightDyn: brightDyn,
        _trackVocalDyn: vocalDyn,
        audioScore: 0,
        lyricsScore: 0,
        score: 0,
        reasons: [],
        audioTwins: [],
        textTwins: [],
        _climbedOver: false,
      };
    });

    // Compute per-section intensity percentile rank among singing sections
    const singingSecs = secData.filter((s) => !s.isCreditSec);
    const sortedSecInts = singingSecs.map((s) => s.intNorm).sort((a, b) => a - b);
    for (const s of secData) {
      if (s.isCreditSec || !sortedSecInts.length) {
        s.intRank = 0;
        continue;
      }
      let below = 0;
      for (const v of sortedSecInts) if (v <= s.intNorm + 1e-6) below++;
      s.intRank = below / sortedSecInts.length;
    }

    // 4. Pairwise Audio Self-Similarity (RMS + 4-Band Spectral + Sliding-Window Sub-Match!) & Text Similarity
    const S_audio = Array.from({ length: secData.length }, () => new Float32Array(secData.length));
    const S_text = Array.from({ length: secData.length }, () => new Float32Array(secData.length));
    const specSimW = (hasSpec && hasRms) ? (rmsDyn < 0.12 ? 0.85 : 0.64) : (hasSpec ? 1.0 : 0.0);
    const audioTwinThresh = hasSpec ? 0.68 : 0.72;

    for (let a = 0; a < secData.length; a++) {
      if (secData[a].isCreditSec) continue;
      for (let b = a + 1; b < secData.length; b++) {
        if (secData[b].isCreditSec) continue;

        // Text similarity (sufficient secondary signal)
        const tr = computeSectionTextSimilarity(secData[a], secData[b], norms);
        S_text[a][b] = S_text[b][a] = tr.sim;
        const isTextTwin = tr.sim >= 0.68 || (tr.matchedLines >= 2 && tr.sim >= 0.55);
        if (isTextTwin) {
          secData[a].textTwins.push({ idx: b, sim: tr.sim });
          secData[b].textTwins.push({ idx: a, sim: tr.sim });
        }

        // Audio self-similarity: full-span when durRatio >= 0.64, plus sliding-window sub-match for
        // extended / double choruses (0.42 <= durRatio < 0.64)! Guard against matching quiet verses to loud choruses!
        if (audioUsable) {
          const intDiff = Math.abs(secData[a].intNorm - secData[b].intNorm);
          const durRatio = Math.min(secData[a].spanSec, secData[b].spanSec) / Math.max(secData[a].spanSec, secData[b].spanSec);
          let sim = 0;
          if (durRatio >= 0.64 && intDiff <= 0.34) {
            const sRms = hasRms ? computeRmsSimilarity(secData[a], secData[b], rmsDyn) : 0;
            const sSpec = hasSpec ? compute4BandSpectralSimilarity(secData[a], secData[b]) : 0;
            sim = specSimW * sSpec + (1 - specSimW) * sRms;
          } else if (durRatio >= 0.42 && durRatio < 0.64 && intDiff <= 0.26) {
            const shortSec = secData[a].spanSec <= secData[b].spanSec ? secData[a] : secData[b];
            const longSec = shortSec === secData[a] ? secData[b] : secData[a];
            sim = computeSubWindowAudioSimilarity(shortSec, longSec, audioProfile, dur, hasRms, hasSpec, specSimW, rmsDyn);
          }
          if (sim > 0) {
            S_audio[a][b] = S_audio[b][a] = sim;
            const effThresh = durRatio < 0.64 ? audioTwinThresh + 0.03 : audioTwinThresh;
            if (sim >= effThresh) {
              secData[a].audioTwins.push({ idx: b, sim });
              secData[b].audioTwins.push({ idx: a, sim });
            }
          }
        }
      }
    }

    // 5. Unified Reward / Penalty Scoring (Audio Dominant ~72%, Lyrics Subordinate Booster ~28%)
    //    Tracks audioScore and lyricsScore separately so repeated lyrics NEVER inflate the cutoff against varied-lyric choruses!
    const addAudioPts = (s, pts, label) => {
      s.audioScore += pts;
      s.score += pts;
      s.reasons.push(`${label}${pts >= 0 ? '+' : ''}${pts}`);
    };
    const addLyricsPts = (s, pts, label) => {
      s.lyricsScore += pts;
      s.score += pts;
      s.reasons.push(`${label}${pts >= 0 ? '+' : ''}${pts}`);
    };
    const maxChorusSpanSec = medianStartInterval >= 5.2 ? 55.0 : 45.0;

    if (audioUsable) {
      for (let i = 0; i < secData.length; i++) {
        const s = secData[i];
        if (s.isCreditSec) {
          addAudioPts(s, -100, '制作信息');
          continue;
        }

        // --- Dimension 1: Audio Loudness / 4-Band Spectral Lift (Audio Dominant) ---
        if (s.intNorm >= 0.70 || (s.intRank >= 0.72 && s.intNorm >= 0.58)) {
          addAudioPts(s, 26, hasSpec && rmsDyn < 0.12 ? '高频/人声高亮主峰' : '高能量主峰');
        } else if (s.intNorm >= 0.52 || (s.intRank >= 0.56 && s.intNorm >= 0.48)) {
          addAudioPts(s, 14, '中高能量');
        } else if (s.intNorm <= 0.40) {
          addAudioPts(s, -22, '低能量/暗淡段落');
        }

        // Entry jump relative to previous singing section (Pre-Chorus -> Chorus burst!)
        // IMPORTANT: NEVER penalize a still-high-energy chorus continuation (intNorm >= 0.60) as a "verse drop"!
        let prevSing = null;
        for (let p = i - 1; p >= 0; p--) {
          if (!secData[p].isCreditSec) { prevSing = secData[p]; break; }
        }
        let nextSing = null;
        for (let q = i + 1; q < secData.length; q++) {
          if (!secData[q].isCreditSec) { nextSing = secData[q]; break; }
        }
        const deltaI = prevSing ? (s.intNorm - prevSing.intNorm) : 0;
        s._deltaI = deltaI;
        s._prevSing = prevSing;
        s._nextSing = nextSing;
        if (prevSing) {
          if (deltaI >= 0.18) addAudioPts(s, 14, '入段爆发跃升');
          else if (deltaI >= 0.09) addAudioPts(s, 7, '入段能量抬升');
          else if (deltaI <= -0.18 && s.intNorm < 0.60) addAudioPts(s, -12, '入段能量跌落');
        }

        // Sustained stability (genuine chorus energy rather than single drum spike)
        if (s.intNorm >= 0.62 && s.lineCount >= 2 && s.spanSec >= 6.0) {
          addAudioPts(s, 6, '持续高能稳定');
        }

        // --- Dimension 2: Energy-Coupled Audio Self-Similarity (High-Energy Twin Isolation!) ---
        if (s.audioTwins.length >= 1) {
          const hiTwins = s.audioTwins.filter((tw) => secData[tw.idx].intNorm >= 0.52);
          const loTwins = s.audioTwins.filter((tw) => secData[tw.idx].intNorm <= 0.45);
          if (s.intNorm >= 0.52 && hiTwins.length >= 1) {
            let hiSum = s.intNorm;
            for (const tw of hiTwins) hiSum += secData[tw.idx].intNorm;
            const hiClusterInt = hiSum / (hiTwins.length + 1);
            if (hiClusterInt >= 0.55) {
              const pts = hiTwins.length >= 2 ? 30 : 24;
              addAudioPts(s, pts, hasSpec ? `频谱/波形高能同构×${hiTwins.length + 1}` : `波形高能同构×${hiTwins.length + 1}`);
            }
          } else if (s.intNorm <= 0.44 && loTwins.length >= 1 && hiTwins.length === 0) {
            // Suppress Verse 1 <-> Verse 2 low-energy twins!
            addAudioPts(s, -12, '低能同构主歌群抑制');
          }
        }

        // --- Dimension 3: Lyrics Signals (Subordinate Sufficient Boost — NEVER inflates relative cutoff!) ---
        if (s.textTwins.length >= 1) {
          const pts = s.textTwins.length >= 2 ? 14 : 10;
          addLyricsPts(s, pts, `歌词复现×${s.textTwins.length + 1}`);
        }
        if (s.isFillerSec) addLyricsPts(s, -16, '拟声填充段');
        if (s.hasTitleHook) addLyricsPts(s, 8, '曲名点题');

        // --- Dimension 4: Musical Structure, Position & Span ---
        if ((s.relMid >= 0.22 && s.relMid <= 0.52) || (s.relMid >= 0.64 && s.relMid <= 0.96)) {
          addAudioPts(s, 6, '黄金结构区');
        }
        if (s.gapBefore >= 3.5 && s.intNorm >= 0.55) {
          addAudioPts(s, 8, '间奏后高能回归');
        }
        if (s.relStart < 0.10 && s.intNorm < 0.58 && s.textTwins.length === 0) {
          addAudioPts(s, s.audioTwins.length === 0 ? -16 : -10, '开头弱主歌位');
        }
        if (s.spanSec >= 9.0 && s.spanSec <= maxChorusSpanSec && s.lineCount >= 2 && s.lineCount <= 9) {
          addAudioPts(s, 6, '经典副歌跨度');
        }
        if (s.lineCount === 1 && s.spanSec < 5.5) {
          addAudioPts(s, -20, '孤立短句');
        }
        if (s.lineCount / totalSingingLines > 0.46 && s.lineCount >= 8) {
          addAudioPts(s, -14, '超长段落');
        }
        if (s.hasTailLong) {
          addAudioPts(s, 4, '长尾音释放');
        }
      }

      // Identify the song's Primary High-Energy Anchor Chorus
      let anchorSec = null;
      for (const s of secData) {
        if (!s.isCreditSec && (!anchorSec || s.score > anchorSec.score)) anchorSec = s;
      }
      const anchorInt = anchorSec ? anchorSec.intNorm : 0.85;

      // Mark genuine Pre-Chorus ramps (medium energy immediately climbed over by a much louder next section!)
      for (const s of secData) {
        if (s.isCreditSec) continue;
        const ns = s._nextSing;
        const gapToNext = ns ? Math.max(0, ns.tStart - s.tEnd) : 99;
        s._climbedOver = !!(ns && gapToNext <= 7.0 && (ns.intNorm - s.intNorm >= 0.16) && s.intNorm < anchorInt - 0.14);
      }

      // Pass 5B-1: Acoustic-Peer Boost for Varied-Lyric Choruses!
      // If a section hits the song's true chorus-tier acoustic peak (high loudness + matching spectral vocal/brightness
      // texture + genuine entry burst / post-interlude, and NOT a pre-chorus ramp), boost it into chorus tier
      // even when its lyrics are 100% unique and its arrangement/length differed from Chorus 1!
      if (anchorSec && anchorSec.audioScore >= 40 && anchorInt >= 0.66) {
        const anchorBright = anchorSec.specFeat?.brightMean ?? 0;
        const anchorVocal = anchorSec.specFeat?.vocalMean ?? 0;
        for (const s of secData) {
          if (s.idx === anchorSec.idx || s.isCreditSec || s.isFillerSec || s._climbedOver) continue;
          if (s.lineCount < 2 && s.spanSec < 6.5) continue;
          const alreadyHasHiTwin = s.reasons.some((r) => r.includes('高能同构'));
          if (alreadyHasHiTwin) continue;

          const nearAnchorPeak = s.intNorm >= Math.max(0.72, anchorInt - 0.18);
          const strongEntry = s._deltaI >= 0.14 || s.gapBefore >= 3.2 || (s._prevSing && s._prevSing.intNorm >= 0.70);
          if (!nearAnchorPeak || !strongEntry) continue;

          let specOk = true;
          if (hasSpec && anchorSec.specFeat && s.specFeat) {
            const brClose = Math.max(0, 1 - Math.abs(s.specFeat.brightMean - anchorBright) / Math.max(0.06, brightDyn || 0.12));
            const vocClose = Math.max(0, 1 - Math.abs(s.specFeat.vocalMean - anchorVocal) / Math.max(0.08, vocalDyn || 0.14));
            specOk = brClose >= 0.45 || vocClose >= 0.45;
          }
          if (specOk) {
            addAudioPts(s, 16, '主峰声学同质副歌');
          }
        }
      }

      // Pass 5B-2: Quiet Final Breakdown Chorus ("落ちサビ") Protection
      // If a strong high-energy anchor chorus exists (topScore >= 46), protect a late quiet acoustic
      // chorus that is a strong TEXT-TWIN of the anchor chorus (compensating for quiet piano breakdown)!
      if (anchorSec && anchorSec.score >= 46) {
        for (const s of secData) {
          if (s.idx === anchorSec.idx || s.isCreditSec) continue;
          const tSim = S_text[s.idx][anchorSec.idx];
          if (tSim >= 0.72 && s.intNorm < 0.48 && s.relMid >= 0.55) {
            const lift = Math.min(48, Math.max(28, Math.round(38 - s.score)));
            addLyricsPts(s, lift, '清唱副歌同簇保护');
          }
        }
      }
    } else {
      // Strict Conservative Fallback Mode (when audio is unavailable / still decoding):
      // Never blindly guess odd/even sections or light up random non-repeating verses!
      const repeatRatio = textRepeatMask.filter(Boolean).length / totalSingingLines;
      const isAbabFullRepeat = repeatRatio > 0.72 && totalSingingLines >= 10;

      // Identify sections anchored by Title Hook on ABAB full-repeat tracks
      const titleHookIdxSet = new Set();
      if (isAbabFullRepeat) {
        for (let i = 0; i < secData.length; i++) {
          if (!secData[i].isCreditSec && secData[i].hasTitleHook && secData[i].lineCount >= 2) {
            titleHookIdxSet.add(i);
          }
        }
      }

      for (let i = 0; i < secData.length; i++) {
        const s = secData[i];
        if (s.isCreditSec) {
          addLyricsPts(s, -100, '制作信息');
          continue;
        }
        if (isAbabFullRepeat) {
          // On ABAB full-repeat tracks without audio, ONLY highlight sections confirmed by Title Hook
          // (or direct text-twins of a Title-Hook section); otherwise stay cleanly unmarked until audio arrives!
          const isTitleAnchored = titleHookIdxSet.has(i)
            || s.textTwins.some((tw) => titleHookIdxSet.has(tw.idx));
          if (isTitleAnchored) {
            addLyricsPts(s, 30, 'ABAB点题副歌簇');
          } else {
            addLyricsPts(s, -10, 'ABAB无音频保守跳过');
          }
        } else if (s.textTwins.length >= 1 && s.lineCount >= 2) {
          const pts = s.textTwins.length >= 2 ? 32 : 26;
          addLyricsPts(s, pts, `歌词复现×${s.textTwins.length + 1}`);
        } else {
          // Without audio, NEVER promote an unrepeated verse purely via title/position/span!
          addLyricsPts(s, -18, '无音频非复现保守抑制');
        }
        if (s.isFillerSec) addLyricsPts(s, -18, '拟声填充段');
        if (s.hasTitleHook) addLyricsPts(s, 10, '曲名点题');
        if ((s.relMid >= 0.22 && s.relMid <= 0.52) || (s.relMid >= 0.64 && s.relMid <= 0.96)) {
          addLyricsPts(s, 6, '黄金结构区');
        }
        if (s.spanSec >= 9.0 && s.spanSec <= maxChorusSpanSec && s.lineCount >= 2 && s.lineCount <= 9) {
          addLyricsPts(s, 6, '经典副歌跨度');
        }
        if (s.relStart < 0.10 && s.textTwins.length === 0) addLyricsPts(s, -16, '开头位');
        if (s.lineCount === 1 && s.spanSec < 5.5) addLyricsPts(s, -22, '孤立短句');
        if (s.hasTailLong) addLyricsPts(s, 4, '长尾音释放');
      }
    }

    // 6. Global Selection Gates: Absolute Floor + Audio-Decoupled Pre-Chorus Elimination + Coverage Cap
    const validSecs = secData.filter((s) => !s.isCreditSec);
    validSecs.sort((a, b) => b.score - a.score);
    const topSec = validSecs[0] || null;
    const topScore = topSec ? topSec.score : 0;
    const topAudioScore = audioUsable ? Math.max(0, ...validSecs.map((s) => s.audioScore)) : topScore;
    const topInt = topSec ? topSec.intNorm : 0.85;

    const absFloor = audioUsable ? 34 : 28;
    const maxCoverageLines = Math.max(4, Math.floor(totalSingingLines * 0.58));
    const chosenSet = new Set();
    let usedLines = 0;

    for (const s of validSecs) {
      const isTextTwinOfTop = !!(topSec && S_text[s.idx][topSec.idx] >= 0.68);
      const isAudioTwinOfTop = !!(topSec && audioUsable && S_audio[s.idx][topSec.idx] >= audioTwinThresh);
      let isTwinOfChosen = isTextTwinOfTop || isAudioTwinOfTop;
      if (!isTwinOfChosen && chosenSet.size > 0 && !s._climbedOver) {
        for (const cIdx of chosenSet) {
          if (S_text[s.idx][cIdx] >= 0.68 && (!audioUsable || s.intNorm >= 0.52)) {
            isTwinOfChosen = true;
            break;
          }
          if (audioUsable && S_audio[s.idx][cIdx] >= audioTwinThresh && s.intNorm >= 0.58) {
            isTwinOfChosen = true;
            break;
          }
        }
      }
      const isTwinOfTop = isTwinOfChosen;
      const isPeakChorus = !!(audioUsable && !s._climbedOver && !s.isFillerSec
        && s.intNorm >= Math.max(0.72, topInt - 0.18)
        && (s.lineCount >= 2 || s.spanSec >= 6.5));

      const effectiveFloor = (isTwinOfTop || isPeakChorus) ? absFloor - 4 : absFloor;
      if (s.score < effectiveFloor) continue;

      if (audioUsable) {
        // Explicit Pre-Chorus ramp elimination (medium energy climbing right into a much louder Chorus!)
        if (s._climbedOver && !isTextTwinOfTop && s.intNorm < topInt - 0.18 && s.audioScore < topAudioScore * 0.78) {
          s.reasons.push('导歌抬升段淘汰');
          continue;
        }
        // Audio-decoupled relative rejection: compare pure audioScore against topAudioScore so
        // Chorus 1's lyrics-repeat bonus NEVER pushes a varied-lyric Chorus 2 below the cutoff!
        if (topSec && topAudioScore >= 46 && s.idx !== topSec.idx && !isTwinOfTop && !isPeakChorus
            && s.audioScore < topAudioScore * 0.58) {
          s.reasons.push('相对低分淘汰(导歌)');
          continue;
        }
      } else if (topSec && topScore >= 48 && s.idx !== topSec.idx && !isTwinOfTop && s.score < topScore * 0.58) {
        s.reasons.push('相对低分淘汰(导歌)');
        continue;
      }

      if (usedLines + s.lineCount > maxCoverageLines && chosenSet.size > 0) {
        // Allow exact twin OR verified acoustic-peak chorus up to 68% so 3-chorus / short songs aren't truncated!
        const twinCap = Math.max(6, Math.ceil(totalSingingLines * 0.68));
        if (!((isTwinOfTop || isPeakChorus) && usedLines + s.lineCount <= twinCap)) {
          s.reasons.push('占比封顶跳过');
          continue;
        }
      }

      chosenSet.add(s.idx);
      usedLines += s.lineCount;
    }

    const nextFlags = new Array(n).fill(false);
    for (const s of secData) {
      const chosen = chosenSet.has(s.idx);
      s.chosen = chosen;
      if (chosen) {
        for (let i = s.start; i <= s.end; i++) {
          if (!isCredit[i]) nextFlags[i] = true;
        }
      }
    }

    // Bridge isolated 1-line variation inside a chosen chorus run
    bridgeChorusRuns(nextFlags, lines);

    let changed = false;
    let hasChorus = false;
    for (let i = 0; i < n; i++) {
      const flag = !!nextFlags[i];
      if (!!lines[i].isChorus !== flag) {
        lines[i].isChorus = flag;
        changed = true;
      }
      if (flag) hasChorus = true;
    }

    const method = !hasChorus
      ? 'none'
      : (audioUsable
        ? (hasSpec ? 'audio-spectral+lyrics' : 'audio-rms+lyrics')
        : 'text-fallback');

    const debug = {
      method,
      audioUsable,
      hasRms,
      hasSpec,
      rmsDyn: Math.round(rmsDyn * 1000) / 1000,
      brightDyn: Math.round(brightDyn * 1000) / 1000,
      rmsWeight: Math.round(rmsWeight * 100) / 100,
      specWeight: Math.round(specWeight * 100) / 100,
      topScore: Math.round(topScore * 10) / 10,
      topAudioScore: Math.round(topAudioScore * 10) / 10,
      sections: secData.map((s) => ({
        idx: s.idx,
        lines: `${s.start}-${s.end}`,
        time: `${s.tStart.toFixed(1)}s-${s.tEnd.toFixed(1)}s`,
        intNorm: Math.round(s.intNorm * 100) / 100,
        audioScore: Math.round(s.audioScore * 10) / 10,
        lyricsScore: Math.round(s.lyricsScore * 10) / 10,
        score: Math.round(s.score * 10) / 10,
        chosen: !!s.chosen,
        audioTwins: s.audioTwins.map((t) => `${t.idx}(${t.sim.toFixed(2)})`),
        textTwins: s.textTwins.map((t) => `${t.idx}(${t.sim.toFixed(2)})`),
        reasons: s.reasons,
      })),
    };

    parsed.hasChorus = hasChorus;
    parsed.chorusMethod = method;
    parsed.chorusDebug = debug;
    return { changed, hasChorus, method, debug };
  }

  function applyWaveformChorusFusion(parsed, audioInput, trackDurationSec = 0, options = {}) {
    return evaluateChorusByScoring(parsed, audioInput, {
      trackDurationSec,
      trackTitle: options?.trackTitle || parsed?._trackTitle || '',
      offsetSec: options?.offsetSec || 0,
    });
  }

  function analyzeLyricsSemantics(parsed, trackDurationSec = 0, audioInput = null, options = {}) {
    if (!parsed || !parsed.synced || !Array.isArray(parsed.lines) || !parsed.lines.length) {
      return parsed;
    }

    const lines = parsed.lines;
    const n = lines.length;
    const isGenuineWbw = !!parsed.isWordByWord;
    if (options?.trackTitle) parsed._trackTitle = options.trackTitle;

    let hasExplicitSongPartChorus = false;
    for (let i = 0; i < n; i++) {
      if (lines[i].songPart && /chorus|refrain|hook/i.test(lines[i].songPart)) {
        hasExplicitSongPartChorus = true;
      }
    }

    // 1. Per-line Pace Adaptation + Sustained/Tail Long-Note Marking + Interlude Gap + x-bg Words
    let hasLongNotes = false;
    let hasInterludes = false;

    for (let i = 0; i < n; i++) {
      const line = lines[i];
      const next = lines[i + 1];

      const units = countSemanticUnits(line.text);
      const lineIsGenuineWbw = isGenuineWbw && line.isWordByWord === true && !line.isEstimatedWords && Array.isArray(line.words) && line.words.length >= 1;

      let vocalEnd = 0;
      if (Array.isArray(line.words) && line.words.length > 0) {
        vocalEnd = line.words[line.words.length - 1].end || 0;
      }
      if (!(vocalEnd > line.time) && typeof line.endTime === 'number' && line.endTime > line.time) {
        vocalEnd = line.endTime;
      }
      if (!(vocalEnd > line.time)) {
        const naturalDur = Math.min(9.5, Math.max(1.8, units * 0.45 + 0.6));
        const nextBound = (next && next.time > line.time) ? (next.time - 0.12) : (trackDurationSec > line.time ? trackDurationSec : line.time + naturalDur);
        vocalEnd = line.time + Math.min(naturalDur, Math.max(0.4, nextBound - line.time));
      }
      line.vocalEnd = Math.round(vocalEnd * 1000) / 1000;

      const singDur = Math.max(0.45, Math.min(11.0, vocalEnd - line.time));
      const paceRate = units / singDur;

      let pace = 'mid';
      let letterSpacingEm = 0.022;
      let dampMs = 430;
      if (paceRate < 2.35) {
        pace = 'slow';
        const slowFactor = Math.min(1, Math.max(0, (2.35 - paceRate) / 1.35));
        letterSpacingEm = Math.round((0.036 + slowFactor * 0.028) * 1000) / 1000;
        dampMs = Math.round(490 + slowFactor * 90);
      } else if (paceRate > 4.4) {
        pace = 'fast';
        const fastFactor = Math.min(1, Math.max(0, (paceRate - 4.4) / 3.0));
        letterSpacingEm = Math.round((0.010 - fastFactor * 0.010) * 1000) / 1000;
        dampMs = Math.round(360 - fastFactor * 60);
      } else {
        const tMid = (paceRate - 2.35) / (4.4 - 2.35);
        letterSpacingEm = Math.round((0.034 - tMid * 0.022) * 1000) / 1000;
        dampMs = Math.round(470 - tMid * 90);
      }

      line.pace = pace;
      line.paceRate = Math.round(paceRate * 100) / 100;
      line.letterSpacingEm = letterSpacingEm;
      line.dampMs = dampMs;

      // Sustained long notes (> 0.75s, <= 12 chars) + AMLL-style last-word tail emphasis (1.5x emotional lift!)
      let lineHasLong = false;
      if (Array.isArray(line.words)) {
        let lastNonEmptyIdx = -1;
        for (let wi = line.words.length - 1; wi >= 0; wi--) {
          if (String(line.words[wi].text || '').trim().length > 0) {
            lastNonEmptyIdx = wi;
            break;
          }
        }
        for (let wi = 0; wi < line.words.length; wi++) {
          const w = line.words[wi];
          const wDur = (Number(w.end) || 0) - (Number(w.start) || 0);
          const trimmed = String(w.text || '').trim();
          w.dur = Math.round(Math.max(0, wDur) * 1000) / 1000;
          w.isLastWord = wi === lastNonEmptyIdx;
          const validShortWord = trimmed.length > 0 && trimmed.length <= 12;
          w.isLongNote = !!(lineIsGenuineWbw && validShortWord && wDur > 0.75);
          w.isTailLongNote = !!(lineIsGenuineWbw && validShortWord && w.isLastWord && wDur > 0.68);
          if (w.isTailLongNote) w.isLongNote = true;
          if (w.isLongNote) {
            lineHasLong = true;
            hasLongNotes = true;
          }
        }
      }
      line.hasLongNotes = lineHasLong;

      // Ensure x-bg harmony line has word spans for independent floating sweep
      if (line.bg && line.bg.text && (!Array.isArray(line.bg.words) || !line.bg.words.length)) {
        const bgStart = Number(line.bg.time) || line.time;
        const bgEnd = Math.max(bgStart + 0.5, Number(line.bg.endTime) || line.vocalEnd);
        const bgToks = tokenizeLineForPseudoWords(line.bg.text);
        if (bgToks.length) {
          const totalW = bgToks.reduce((acc, tok) => acc + tok.weight, 0) || 1;
          let curT = bgStart;
          line.bg.words = bgToks.map((tok, idx) => {
            const d = ((bgEnd - bgStart) * tok.weight) / totalW;
            const end = idx === bgToks.length - 1 ? bgEnd : curT + d;
            const obj = { start: curT, end, text: tok.text, isEstimated: true };
            curT = end;
            return obj;
          });
        }
      }

      // Interlude gap detection (> 4.5s silent gap between vocal end and next line start)
      if (next && typeof next.time === 'number' && next.time > vocalEnd) {
        const gap = Math.round((next.time - vocalEnd) * 1000) / 1000;
        line.gapAfterSec = gap;
        if (gap > 4.5) {
          line.hasInterludeAfter = true;
          line.interludeStart = Math.round(vocalEnd * 1000) / 1000;
          line.interludeEnd = next.time;
          hasInterludes = true;
        } else {
          line.hasInterludeAfter = false;
        }
      } else {
        line.gapAfterSec = 0;
        line.hasInterludeAfter = false;
      }
    }

    const firstTime = typeof lines[0]?.time === 'number' ? lines[0].time : 0;
    parsed.introInterludeEnd = firstTime > 4.5 ? firstTime : 0;
    if (parsed.introInterludeEnd > 0) hasInterludes = true;
    parsed._hasExplicitSongPartChorus = hasExplicitSongPartChorus;
    parsed.hasLongNotes = hasLongNotes;
    parsed.hasInterludes = hasInterludes;

    // 2. Run Unified Audio-Dominant Reward/Penalty Chorus Scorer (uses audio if provided, else fallback!)
    evaluateChorusByScoring(parsed, audioInput, {
      trackDurationSec,
      trackTitle: options?.trackTitle || parsed._trackTitle || '',
      offsetSec: options?.offsetSec || 0,
    });
    return parsed;
  }

  global.LyricsCore = {
    AUDIO_EXT_RX,
    INSTRUMENTAL_PATTERNS,
    withTimeout,
    unescapeXmlEntities,
    isPlaceholderTransText,
    cleanSearchQuery,
    normalizeTitle,
    compactTitle,
    splitArtists,
    detectTrackVariants,
    hasVariantMismatch,
    isLikelyInstrumental,
    diceSimilarity,
    computeBestTitleSim,
    computeArtistSimilarity,
    scoreCandidate,
    evaluateCandidateMatch,
    formatDurationDiffText,
    parseTtmlTime,
    parseTtmlText,
    stitchTranslationTracks,
    tokenizeLineForPseudoWords,
    applyPseudoWordTimings,
    analyzeLyricsSemantics,
    evaluateChorusByScoring,
    applyWaveformChorusFusion,
  };
})(window);
