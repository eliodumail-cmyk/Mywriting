(() => {
  const W = 2480;
  const H = 3508; // A4 @ 300dpi

  const wrap = document.querySelector('.sheetWrap');
  const sheet = document.getElementById('sheet');
  const paper = document.getElementById('paper');
  const overlay = document.getElementById('overlay');
  const emptyHint = document.getElementById('empty');
  const textInput = document.getElementById('text');
  const stampBtn = document.getElementById('stampBtn');
  const hintEl = document.getElementById('hint');
  const undoBtn = document.getElementById('undoBtn');
  const clearBtn = document.getElementById('clearBtn');
  const exportBtn = document.getElementById('exportBtn');

  paper.width = W;
  paper.height = H;
  overlay.width = W;
  overlay.height = H;
  const ctx = paper.getContext('2d');
  const octx = overlay.getContext('2d');

  const HINT_IDLE = '输入日期或短语，点「盖章」取章，再点纸面落下；可连续盖多枚。';
  const HINT_ARMED = '已取章 — 把鼠标移到左侧纸面，点击落下（Esc 取消）。';

  const state = {
    stamps: [],
    pending: null,
    armed: false,
    ghost: null,
  };

  let hintTimer = null;
  let ghostRaf = 0;

  const CJK_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;

  function mulberry32(a) {
    return () => {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // 行楷：笔画自然连带，中英文和数字都像同一支笔写的
  const HAND_FONT = '"Xingkai SC","HanziPen SC","Hannotate SC","Kaiti SC","STKaiti","Bradley Hand",cursive';

  // 低频弹性扭曲：让同一个字的轮廓每次写出来都略有不同
  function elasticWarp(cv, rand, amp) {
    const w = cv.width;
    const h = cv.height;
    const g = cv.getContext('2d');
    const src = g.getImageData(0, 0, w, h).data;
    const out = g.createImageData(w, h);
    const dst = out.data;

    const gx = 4;
    const gy = 4;
    const gw = gx + 1;
    const fx = new Float32Array(gw * (gy + 1));
    const fy = new Float32Array(gw * (gy + 1));
    for (let i = 0; i < fx.length; i++) {
      fx[i] = (rand() - 0.5) * 2 * amp;
      fy[i] = (rand() - 0.5) * 2 * amp;
    }
    const phaseX = rand() * Math.PI * 2;
    const phaseY = rand() * Math.PI * 2;

    const field = (arr, u, v) => {
      const gxv = u * gx;
      const gyv = v * gy;
      const x0 = gxv >= gx ? gx - 1 : Math.floor(gxv);
      const y0 = gyv >= gy ? gy - 1 : Math.floor(gyv);
      const tx = gxv - x0;
      const ty = gyv - y0;
      const i00 = y0 * gw + x0;
      const a = arr[i00];
      const b = arr[i00 + 1];
      const c2 = arr[i00 + gw];
      const d = arr[i00 + gw + 1];
      return (a * (1 - tx) + b * tx) * (1 - ty) + (c2 * (1 - tx) + d * tx) * ty;
    };

    const xmax = w - 1;
    const ymax = h - 1;

    for (let y = 0; y < h; y++) {
      const v = y / ymax;
      for (let x = 0; x < w; x++) {
        const u = x / xmax;
        const dx = field(fx, u, v) + Math.sin(v * 4.6 + phaseX) * amp * 0.35;
        const dy = field(fy, u, v) + Math.sin(u * 3.1 + phaseY) * amp * 0.3;

        let sx = x + dx;
        let sy = y + dy;
        if (sx < 0) sx = 0; else if (sx > xmax) sx = xmax;
        if (sy < 0) sy = 0; else if (sy > ymax) sy = ymax;

        const x0 = Math.floor(sx);
        const y0 = Math.floor(sy);
        const x1 = x0 < xmax ? x0 + 1 : xmax;
        const y1 = y0 < ymax ? y0 + 1 : ymax;
        const tx = sx - x0;
        const ty = sy - y0;

        const i00 = (y0 * w + x0) * 4;
        const i10 = (y0 * w + x1) * 4;
        const i01 = (y1 * w + x0) * 4;
        const i11 = (y1 * w + x1) * 4;

        const w00 = (1 - tx) * (1 - ty);
        const w10 = tx * (1 - ty);
        const w01 = (1 - tx) * ty;
        const w11 = tx * ty;

        const a00 = src[i00 + 3];
        const a10 = src[i10 + 3];
        const a01 = src[i01 + 3];
        const a11 = src[i11 + 3];
        const alpha = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11;

        if (alpha < 0.5) continue;

        const di = (y * w + x) * 4;
        dst[di] = (src[i00] * a00 * w00 + src[i10] * a10 * w10 + src[i01] * a01 * w01 + src[i11] * a11 * w11) / alpha;
        dst[di + 1] = (src[i00 + 1] * a00 * w00 + src[i10 + 1] * a10 * w10 + src[i01 + 1] * a01 * w01 + src[i11 + 1] * a11 * w11) / alpha;
        dst[di + 2] = (src[i00 + 2] * a00 * w00 + src[i10 + 2] * a10 * w10 + src[i01 + 2] * a01 * w01 + src[i11 + 2] * a11 * w11) / alpha;
        dst[di + 3] = alpha;
      }
    }
    g.putImageData(out, 0, 0);
  }

  // 把一段文字渲染成一枚透明底的手写"章"
  function makeStamp(text, seed) {
    const rand = mulberry32(seed);
    const stack = HAND_FONT;
    const baseSize = (CJK_RE.test(text) ? 118 : 150) * (0.97 + rand() * 0.06);

    const meter = document.createElement('canvas').getContext('2d');
    meter.font = `${baseSize}px ${stack}`;
    const chars = Array.from(text);
    const advances = chars.map((ch) => meter.measureText(ch).width);
    const tracking = baseSize * 0.012;
    const inkWidth = advances.reduce((a, b) => a + b, 0) + tracking * Math.max(0, chars.length - 1);

    const padX = Math.ceil(baseSize * 0.6);
    const cw = Math.ceil(inkWidth + padX * 2);
    const chh = Math.ceil(baseSize * 2.1);
    const cv = document.createElement('canvas');
    cv.width = cw;
    cv.height = chh;
    const c = cv.getContext('2d');
    c.textAlign = 'center';
    c.textBaseline = 'alphabetic';

    const baseline = chh * 0.72;
    const phase = rand() * Math.PI * 2;
    const slant = (rand() - 0.5) * 0.12; // 这一枚章的整体书写角度
    let x = padX;
    let drift = 0;
    let driftV = 0;

    const tmpH = Math.ceil(baseSize * 2.4);
    const tmpBaseline = tmpH * 0.72;

    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      const adv = advances[i];

      if (ch === ' ' || ch === '\u00A0') {
        x += adv * (0.95 + rand() * 0.10) + tracking;
        continue;
      }

      // 基线游走：慢波 + 随机游走，模拟手写起伏
      driftV = driftV * 0.6 + (rand() - 0.5) * baseSize * 0.022;
      drift += driftV;
      drift *= 0.9;
      if (drift > baseSize * 0.055) drift = baseSize * 0.055;
      if (drift < -baseSize * 0.055) drift = -baseSize * 0.055;

      const rot = (rand() - 0.5) * 0.09;             // 单字倾斜
      const shear = slant + (rand() - 0.5) * 0.07;   // 整体角度上再各自小幅变化
      const kx = 0.91 + rand() * 0.16;               // 宽窄不一
      const ky = 0.93 + rand() * 0.16;               // 高低不一
      const dy = drift + Math.sin(i * 0.9 + phase) * baseSize * 0.012 + (rand() - 0.5) * baseSize * 0.045;
      const shade = 13 + Math.floor(rand() * 17);    // 墨色变化
      const alpha = 0.80 + rand() * 0.20;            // 有的字下笔轻

      const tw = Math.ceil(adv + baseSize * 1.2);
      const tcv = document.createElement('canvas');
      tcv.width = tw;
      tcv.height = tmpH;
      const t = tcv.getContext('2d');
      t.font = `${baseSize}px ${stack}`;
      t.textAlign = 'center';
      t.textBaseline = 'alphabetic';

      t.save();
      t.translate(tw / 2, tmpBaseline + dy);
      t.rotate(rot);
      t.transform(1, 0, shear, 1, 0, 0);
      t.scale(kx, ky);
      t.globalAlpha = alpha;
      t.fillStyle = `rgb(${shade},${shade + 4},${shade + 12})`;
      t.fillText(ch, 0, 0);
      t.restore();

      // 每个字单独形变，重复的字、重复盖章也会长得不一样
      const rel = Math.min(1, Math.max(0.3, adv / (baseSize * 0.55)));
      elasticWarp(tcv, rand, baseSize * 0.045 * rel);

      c.globalAlpha = 1;
      c.drawImage(tcv, Math.round(x + adv / 2 - tw / 2), Math.round(baseline - tmpBaseline));

      x += adv * (0.95 + rand() * 0.10) + tracking * (0.5 + rand() * 1.1);
    }

    // 笔压浓淡 + 边缘毛糙，避免"字体感"
    const img = c.getImageData(0, 0, cw, chh);
    const d = img.data;
    for (let py = 0; py < chh; py++) {
      for (let px = 0; px < cw; px++) {
        const idx = (py * cw + px) * 4;
        const a = d[idx + 3];
        if (a === 0) continue;
        const n = Math.sin(px * 0.021 + py * 0.013);
        const pressure = 0.93 + 0.11 * (0.5 + 0.5 * n);
        if (a < 210 && rand() < 0.08) {
          d[idx + 3] = 0;
          continue;
        }
        let na = a * pressure * (0.96 + rand() * 0.05);
        if (na > 255) na = 255;
        d[idx + 3] = na;
      }
    }
    c.putImageData(img, 0, 0);
    return cv;
  }

  function buildPending(text, seed) {
    const canvas = makeStamp(text, seed);
    const scale = Math.min(1, (W - 180) / canvas.width);
    return {
      text,
      seed,
      canvas,
      scale,
      w: canvas.width * scale,
      h: canvas.height * scale,
    };
  }

  function updateUi() {
    stampBtn.classList.toggle('armed', state.armed);
    stampBtn.textContent = state.armed ? '取消' : '盖章';
    document.body.classList.toggle('armed', state.armed);
    emptyHint.classList.toggle('hide', state.stamps.length > 0 || state.armed);
    undoBtn.disabled = state.stamps.length === 0;
    clearBtn.disabled = state.stamps.length === 0;
  }

  function repaint() {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    for (const s of state.stamps) {
      ctx.drawImage(s.canvas, s.x - s.w / 2, s.y - s.h / 2, s.w, s.h);
    }
    updateUi();
  }

  function setHint(text) {
    if (hintTimer) {
      clearTimeout(hintTimer);
      hintTimer = null;
    }
    hintEl.classList.remove('flash');
    hintEl.textContent = text;
  }

  function flashHint(text) {
    if (hintTimer) clearTimeout(hintTimer);
    hintEl.textContent = text;
    hintEl.classList.add('flash');
    hintTimer = setTimeout(() => {
      hintTimer = null;
      hintEl.classList.remove('flash');
      hintEl.textContent = state.armed ? HINT_ARMED : HINT_IDLE;
    }, 2600);
  }

  function drawGhost() {
    octx.clearRect(0, 0, W, H);
    if (!state.armed || !state.pending || !state.ghost) return;
    const p = state.pending;
    octx.globalAlpha = 0.36;
    octx.drawImage(p.canvas, state.ghost.x - p.w / 2, state.ghost.y - p.h / 2, p.w, p.h);
    octx.globalAlpha = 1;
  }

  function pointFromEvent(e) {
    const rect = paper.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * W,
      y: ((e.clientY - rect.top) / rect.height) * H,
    };
  }

  function arm() {
    if (state.armed) {
      disarm();
      return;
    }
    const text = textInput.value.trim();
    if (!text) {
      textInput.focus();
      textInput.classList.remove('shake');
      void textInput.offsetWidth;
      textInput.classList.add('shake');
      setTimeout(() => textInput.classList.remove('shake'), 460);
      flashHint('先在输入框里写点内容。');
      return;
    }
    const seed = (Math.random() * 0xffffffff) >>> 0;
    state.pending = buildPending(text, seed);
    state.armed = true;
    state.ghost = null;
    updateUi();
    drawGhost();
    setHint(HINT_ARMED);
  }

  function disarm() {
    state.armed = false;
    state.pending = null;
    state.ghost = null;
    updateUi();
    drawGhost();
    setHint(HINT_IDLE);
  }

  function buildPdf(jpeg, imgW, imgH) {
    const pw = 595.28;
    const ph = 841.89; // A4，单位 pt
    const enc = new TextEncoder();
    const parts = [];
    const offsets = [];
    let size = 0;

    const put = (data) => {
      const b = typeof data === 'string' ? enc.encode(data) : data;
      parts.push(b);
      size += b.length;
    };
    const start = (n) => {
      offsets[n] = size;
      put(`${n} 0 obj\n`);
    };
    const end = () => put('\nendobj\n');

    put('%PDF-1.4\n');
    start(1); put('<< /Type /Catalog /Pages 2 0 R >>'); end();
    start(2); put('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'); end();
    start(3);
    put(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>`);
    end();

    const content = `q\n${pw} 0 0 ${ph} 0 0 cm\n/Im0 Do\nQ\n`;
    const contentBytes = enc.encode(content);
    start(4);
    put(`<< /Length ${contentBytes.length} >>\nstream\n`);
    put(contentBytes);
    put('\nendstream');
    end();

    start(5);
    put(`<< /Type /XObject /Subtype /Image /Width ${imgW} /Height ${imgH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`);
    put(jpeg);
    put('\nendstream');
    end();

    const xrefStart = size;
    const count = 6;
    let xref = `xref\n0 ${count}\n0000000000 65535 f \n`;
    for (let i = 1; i < count; i++) {
      xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    xref += `trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
    put(xref);

    return new Blob(parts, { type: 'application/pdf' });
  }

  async function makePdfBlob() {
    const jpegBlob = await new Promise((resolve) => paper.toBlob(resolve, 'image/jpeg', 0.94));
    if (!jpegBlob) throw new Error('生成页面图失败');
    const bytes = new Uint8Array(await jpegBlob.arrayBuffer());
    return buildPdf(bytes, W, H);
  }

  function fitSheet() {
    const availW = wrap.clientWidth;
    const availH = wrap.clientHeight;
    if (availW < 10 || availH < 10) return;
    const s = Math.min(availW / W, availH / H);
    sheet.style.width = `${Math.floor(W * s)}px`;
    sheet.style.height = `${Math.floor(H * s)}px`;
  }

  stampBtn.addEventListener('click', arm);

  textInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      arm();
    }
  });

  textInput.addEventListener('input', () => {
    if (!state.armed) return;
    const text = textInput.value.trim();
    if (!text) {
      disarm();
      return;
    }
    state.pending = buildPending(text, state.pending.seed);
    drawGhost();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.armed) disarm();
  });

  sheet.addEventListener('pointermove', (e) => {
    if (!state.armed) return;
    state.ghost = pointFromEvent(e);
    if (!ghostRaf) {
      ghostRaf = requestAnimationFrame(() => {
        ghostRaf = 0;
        drawGhost();
      });
    }
  });

  sheet.addEventListener('pointerleave', () => {
    state.ghost = null;
    drawGhost();
  });

  sheet.addEventListener('click', (e) => {
    if (!state.armed || !state.pending) return;
    const pt = pointFromEvent(e);
    const p = state.pending;
    state.stamps.push({ canvas: p.canvas, x: pt.x, y: pt.y, w: p.w, h: p.h });
    disarm();
    repaint();
  });

  undoBtn.addEventListener('click', () => {
    if (!state.stamps.length) return;
    state.stamps.pop();
    repaint();
  });

  clearBtn.addEventListener('click', () => {
    if (!state.stamps.length) return;
    state.stamps = [];
    repaint();
    flashHint('纸面已清空。');
  });

  exportBtn.addEventListener('click', async () => {
    if (!state.stamps.length) {
      flashHint('纸面上还没有字，先盖一枚再导出。');
      return;
    }
    exportBtn.disabled = true;
    const label = exportBtn.textContent;
    exportBtn.textContent = '正在导出…';
    try {
      const blob = await makePdfBlob();
      const now = new Date();
      const p2 = (n) => String(n).padStart(2, '0');
      const name = `手写落章-${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}-${p2(now.getHours())}${p2(now.getMinutes())}.pdf`;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      flashHint(`已导出 ${name}`);
    } catch (err) {
      console.error(err);
      flashHint('导出失败：' + err.message);
    } finally {
      exportBtn.disabled = false;
      exportBtn.textContent = label;
    }
  });

  new ResizeObserver(fitSheet).observe(wrap);
  fitSheet();
  updateUi();
  repaint();

  // 调试/自检用
  window.__stamp = { makeStamp, buildPdf, makePdfBlob, state, repaint };
})();
