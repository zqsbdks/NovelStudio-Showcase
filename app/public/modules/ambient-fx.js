// 墨境工坊 · Spatial OS WebGL2 实时流体折射着色器 + 3D 视差粒子星云 + 3D 卡片微倾与流光引擎
// 纯原生零依赖实现（WebGL2 不可用时自动优雅降级为 Canvas 2D 多层极光）
(function () {
  const FX_LS_KEY = 'ns_ambient_fx_v1';
  const MOOD_LS_KEY = 'ns_shader_mood_v1';
  const VALID_MOODS = ['aurora', 'cyber', 'emerald'];
  const MOOD_LABELS = {
    aurora: '🌌 深海极光',
    cyber: '🔮 赛博紫金',
    emerald: '💎 翡翠星云',
  };

  const SHEEN_SELECTOR = [
    '.bento-card',
    '.panel',
    '.modal-card',
    '.media-card',
    '.media-console-card',
    '.scene-card',
    '.rb-panel',
    '.dynamic-island',
    '.spatial-rail',
    '.engine-slot',
    '.btn-primary',
    '.hero-cta-btn',
    '.cmd-palette-card',
  ].join(',');

  const TILT_SELECTOR = '[data-tilt-3d], .bento-card';

  const VERT_SRC = `#version 300 es
in vec2 a_position;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
}`;

  const FRAG_SRC = `#version 300 es
precision highp float;

uniform vec2 u_resolution;
uniform vec2 u_mouse;
uniform vec2 u_click;
uniform float u_clickTime;
uniform float u_time;
uniform float u_theme;    // 0.0 = dark obsidian, 1.0 = light opalescent pearl
uniform float u_palette;  // 0 = aurora, 1 = cyber, 2 = emerald

out vec4 fragColor;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i + vec2(0.0, 0.0)), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

mat2 rot2(float a) {
  float c = cos(a), s = sin(a);
  return mat2(c, -s, s, c);
}

float fbm(vec2 p) {
  float v = 0.0;
  float amp = 0.5;
  mat2 r = rot2(0.56);
  for (int i = 0; i < 4; i++) {
    v += amp * noise(p);
    p = r * p * 2.03 + vec2(1.7, 9.2);
    amp *= 0.5;
  }
  return v;
}

vec3 paletteColor(float t, float pal, float theme) {
  vec3 a, b, c, d;
  if (theme > 0.5) {
    // Light opalescent pearl-silk palettes
    if (pal < 0.5) {
      a = vec3(0.89, 0.91, 0.96); b = vec3(0.10, 0.09, 0.11); c = vec3(1.0, 1.0, 1.0); d = vec3(0.56, 0.65, 0.78);
    } else if (pal < 1.5) {
      a = vec3(0.92, 0.89, 0.96); b = vec3(0.11, 0.08, 0.10); c = vec3(1.0, 0.9, 1.0); d = vec3(0.75, 0.55, 0.82);
    } else {
      a = vec3(0.88, 0.95, 0.94); b = vec3(0.09, 0.10, 0.09); c = vec3(1.0, 1.0, 0.95); d = vec3(0.38, 0.58, 0.66);
    }
  } else {
    // Deep luxury obsidian liquid-glass palettes
    if (pal < 0.5) {
      // Aurora: sapphire indigo / teal-cyan / prismatic violet / warm gold caustic
      a = vec3(0.09, 0.11, 0.22); b = vec3(0.19, 0.24, 0.34); c = vec3(1.0, 0.95, 0.85); d = vec3(0.55, 0.72, 0.90);
    } else if (pal < 1.5) {
      // Cyber: obsidian magenta / ultraviolet / rose-gold / champagne
      a = vec3(0.14, 0.08, 0.21); b = vec3(0.28, 0.16, 0.28); c = vec3(1.0, 0.85, 0.95); d = vec3(0.76, 0.32, 0.58);
    } else {
      // Emerald: midnight jade / bioluminescent turquoise / glacial silver
      a = vec3(0.04, 0.14, 0.16); b = vec3(0.10, 0.27, 0.28); c = vec3(0.92, 1.0, 0.98); d = vec3(0.34, 0.56, 0.64);
    }
  }
  return clamp(a + b * cos(6.28318 * (c * t + d)), 0.0, 1.0);
}

void main() {
  vec2 res = max(u_resolution, vec2(1.0));
  vec2 uv = gl_FragCoord.xy / res;
  vec2 p = (gl_FragCoord.xy - 0.5 * res) / min(res.x, res.y);
  vec2 mp = (u_mouse - 0.5 * res) / min(res.x, res.y);
  vec2 cp = (u_click - 0.5 * res) / min(res.x, res.y);

  float t = u_time * 0.14;

  // Pointer optical lensing distortion
  vec2 md = p - mp;
  float mdist = length(md);
  float lens = exp(-mdist * mdist * 3.8) * 0.22;
  p -= md * lens;

  // Click shockwave liquid ripple
  float dt = u_time - u_clickTime;
  if (dt > 0.0 && dt < 2.6) {
    float cdist = length(p - cp);
    float ring = sin((cdist - dt * 0.85) * 26.0) * exp(-abs(cdist - dt * 0.85) * 7.5) * exp(-dt * 1.1);
    p += normalize(p - cp + 0.0001) * ring * 0.045;
  }

  // Domain-warped FBM liquid fluid
  vec2 q = vec2(fbm(p * 1.35 + vec2(t * 0.7, -t * 0.45)), fbm(p * 1.35 + vec2(5.2 - t * 0.5, 1.3 + t * 0.35)));
  vec2 r = vec2(fbm(p * 1.7 + 2.1 * q + vec2(1.7, 9.2) + t * 0.4), fbm(p * 1.7 + 2.1 * q + vec2(8.3, 2.8) - t * 0.3));
  float f = fbm(p * 1.5 + 1.85 * r);

  // Subtle chromatic RGB shift for prismatic liquid iridescence
  float fR = fbm(p * 1.5 + 1.85 * r + vec2(0.032, -0.02));
  float fB = fbm(p * 1.5 + 1.85 * r - vec2(0.032, -0.02));

  vec3 col = paletteColor(f * 0.95 + q.x * 0.42 + t * 0.25, u_palette, u_theme);
  vec3 irid = vec3(
    paletteColor(fR + 0.14 + r.y * 0.3, u_palette, u_theme).r,
    col.g,
    paletteColor(fB - 0.14 + q.y * 0.3, u_palette, u_theme).b
  );
  col = mix(col, irid, 0.58);

  // Liquid caustic ribbons
  float ribbon = pow(1.0 - abs(sin((f * 3.14159 * 2.4) + r.x * 2.2 - t * 1.2)), 6.0);
  vec3 highlightTint = u_theme > 0.5
    ? vec3(1.0, 0.99, 1.0)
    : (u_palette < 0.5 ? vec3(0.45, 0.78, 1.0) : (u_palette < 1.5 ? vec3(1.0, 0.62, 0.85) : vec3(0.38, 0.98, 0.88)));
  col += highlightTint * ribbon * (u_theme > 0.5 ? 0.18 : 0.32);

  // Warm secondary focal caustic bloom
  float glowA = exp(-dot(p - vec2(-0.55 + sin(t * 0.9) * 0.15, 0.34 + cos(t * 0.7) * 0.1), p - vec2(-0.55 + sin(t * 0.9) * 0.15, 0.34 + cos(t * 0.7) * 0.1)) * 2.4);
  float glowB = exp(-dot(p - vec2(0.58 + cos(t * 0.8) * 0.14, -0.25 + sin(t * 0.6) * 0.12), p - vec2(0.58 + cos(t * 0.8) * 0.14, -0.25 + sin(t * 0.6) * 0.12)) * 2.7);
  if (u_theme < 0.5) {
    vec3 orbA = u_palette < 0.5 ? vec3(0.28, 0.33, 0.88) : (u_palette < 1.5 ? vec3(0.62, 0.22, 0.88) : vec3(0.08, 0.62, 0.58));
    vec3 orbB = u_palette < 0.5 ? vec3(0.08, 0.65, 0.62) : (u_palette < 1.5 ? vec3(0.88, 0.52, 0.28) : vec3(0.18, 0.45, 0.82));
    col += orbA * glowA * 0.28 + orbB * glowB * 0.22;
    // Pointer luminous halo
    col += highlightTint * exp(-mdist * mdist * 6.5) * 0.16;
    // Deep velvet vignette
    float vig = smoothstep(1.38, 0.28, length((uv - 0.5) * vec2(1.18, 1.0)));
    col = mix(vec3(0.024, 0.032, 0.068), col, 0.65 + 0.35 * vig);
  } else {
    vec3 orbA = u_palette < 0.5 ? vec3(0.68, 0.74, 0.98) : (u_palette < 1.5 ? vec3(0.92, 0.70, 0.94) : vec3(0.60, 0.93, 0.88));
    vec3 orbB = u_palette < 0.5 ? vec3(0.62, 0.92, 0.88) : (u_palette < 1.5 ? vec3(0.99, 0.86, 0.70) : vec3(0.72, 0.84, 0.99));
    col = mix(col, orbA, glowA * 0.36);
    col = mix(col, orbB, glowB * 0.32);
    col += vec3(0.98, 0.99, 1.0) * exp(-mdist * mdist * 7.0) * 0.12;
    col = clamp(col, 0.82, 0.99);
  }

  // Click shockwave ring glint
  if (dt > 0.0 && dt < 2.2) {
    float cdist = length(p - cp);
    float ringFlash = exp(-abs(cdist - dt * 0.85) * 26.0) * exp(-dt * 1.45);
    col += highlightTint * ringFlash * (u_theme > 0.5 ? 0.16 : 0.45);
  }

  // Ultra-subtle film grain to eliminate gradient banding
  float grain = (hash(gl_FragCoord.xy + fract(u_time)) - 0.5) * 0.014;
  fragColor = vec4(clamp(col + grain, 0.0, 1.0), 1.0);
}`;

  let glCanvas = null;
  let gl = null;
  let glProgram = null;
  let glUniforms = null;
  let hasWebGL2 = false;

  let pCanvas = null;
  let pCtx = null;
  let particles = [];
  let burstWaves = [];

  let rafId = 0;
  let startTs = performance.now();
  let width = 1280;
  let height = 800;
  let dpr = 1;
  let glDpr = 1;

  let targetMouseX = 640;
  let targetMouseY = 400;
  let mouseX = 640;
  let mouseY = 400;
  let pointerInside = false;
  let clickX = 640;
  let clickY = 400;
  let clickSec = -99;

  let pointerRaf = 0;
  let pendingEv = null;
  let lastGlowEl = null;
  let lastTiltEl = null;
  let resizeTimer = null;
  let started = false;
  const boundToggleButtons = [];

  function readStoredBool(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      if (v === '0') return false;
      if (v === '1') return true;
    } catch {}
    return fallback;
  }

  function readStoredMood() {
    try {
      const v = localStorage.getItem(MOOD_LS_KEY);
      if (VALID_MOODS.includes(v)) return v;
    } catch {}
    return 'aurora';
  }

  let fxEnabled = readStoredBool(FX_LS_KEY, true);
  let shaderMood = readStoredMood();

  function moodIndex(mood) {
    return mood === 'cyber' ? 1 : mood === 'emerald' ? 2 : 0;
  }

  function getParticlePalette() {
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    if (isLight) {
      if (shaderMood === 'cyber') {
        return ['rgba(168, 85, 247, ', 'rgba(236, 72, 153, ', 'rgba(217, 119, 6, '];
      }
      if (shaderMood === 'emerald') {
        return ['rgba(13, 148, 136, ', 'rgba(6, 182, 212, ', 'rgba(59, 130, 246, '];
      }
      return ['rgba(99, 102, 241, ', 'rgba(14, 165, 233, ', 'rgba(168, 85, 247, '];
    }
    if (shaderMood === 'cyber') {
      return ['rgba(232, 121, 249, ', 'rgba(251, 146, 60, ', 'rgba(192, 132, 252, ', 'rgba(244, 114, 182, '];
    }
    if (shaderMood === 'emerald') {
      return ['rgba(45, 212, 191, ', 'rgba(56, 189, 248, ', 'rgba(167, 243, 208, ', 'rgba(129, 140, 248, '];
    }
    return ['rgba(129, 140, 248, ', 'rgba(45, 212, 191, ', 'rgba(251, 191, 36, ', 'rgba(192, 132, 252, '];
  }

  function desiredParticleCount() {
    const vw = window.innerWidth || 1280;
    if (vw < 720) return 22;
    if (vw < 1100) return 40;
    return 62;
  }

  function spawnParticle(randomY = true) {
    const pal = getParticlePalette();
    const z = 0.25 + Math.random() * 0.95; // 3D depth: 0.25 far -> 1.2 near
    return {
      x: Math.random() * Math.max(width, 320),
      y: randomY ? Math.random() * Math.max(height, 320) : height + 20,
      z,
      vx: (Math.random() - 0.5) * 0.22 * z,
      vy: -(0.07 + Math.random() * 0.26) * z,
      r: (0.85 + Math.random() * 1.9) * z,
      baseAlpha: (0.18 + Math.random() * 0.44) * (0.45 + 0.55 * z),
      phase: Math.random() * Math.PI * 2,
      wobbleAmp: 0.16 + Math.random() * 0.42,
      wobbleFreq: 0.008 + Math.random() * 0.012,
      colorPrefix: pal[Math.floor(Math.random() * pal.length)],
    };
  }

  function resetParticles() {
    const target = desiredParticleCount();
    particles = [];
    for (let i = 0; i < target; i += 1) {
      particles.push(spawnParticle(true));
    }
  }

  function compileShader(type, source) {
    const s = gl.createShader(type);
    gl.shaderSource(s, source);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      console.warn('[AmbientFX] Shader compile error:', gl.getShaderInfoLog(s));
      gl.deleteShader(s);
      return null;
    }
    return s;
  }

  function initWebGL2() {
    if (!glCanvas) return false;
    try {
      gl = glCanvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: false,
      });
      if (!gl) return false;
      const vs = compileShader(gl.VERTEX_SHADER, VERT_SRC);
      const fs = compileShader(gl.FRAGMENT_SHADER, FRAG_SRC);
      if (!vs || !fs) return false;
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        console.warn('[AmbientFX] Program link error:', gl.getProgramInfoLog(prog));
        return false;
      }
      gl.useProgram(prog);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
        gl.STATIC_DRAW,
      );
      const posLoc = gl.getAttribLocation(prog, 'a_position');
      gl.enableVertexAttribArray(posLoc);
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

      glProgram = prog;
      glUniforms = {
        res: gl.getUniformLocation(prog, 'u_resolution'),
        mouse: gl.getUniformLocation(prog, 'u_mouse'),
        click: gl.getUniformLocation(prog, 'u_click'),
        clickTime: gl.getUniformLocation(prog, 'u_clickTime'),
        time: gl.getUniformLocation(prog, 'u_time'),
        theme: gl.getUniformLocation(prog, 'u_theme'),
        palette: gl.getUniformLocation(prog, 'u_palette'),
      };
      return true;
    } catch (err) {
      console.warn('[AmbientFX] WebGL2 unavailable, falling back to CSS aurora:', err);
      return false;
    }
  }

  function resizeCanvases() {
    width = Math.max(window.innerWidth || 1280, 320);
    height = Math.max(window.innerHeight || 800, 320);
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    glDpr = Math.min(window.devicePixelRatio || 1, 1.35);

    if (glCanvas) {
      const gw = Math.round(width * glDpr);
      const gh = Math.round(height * glDpr);
      glCanvas.setAttribute('width', String(gw));
      glCanvas.setAttribute('height', String(gh));
      glCanvas.style.width = '100%';
      glCanvas.style.height = '100%';
      if (gl && hasWebGL2) {
        gl.viewport(0, 0, gw, gh);
      }
    }
    if (pCanvas) {
      const pw = Math.round(width * dpr);
      const ph = Math.round(height * dpr);
      pCanvas.setAttribute('width', String(pw));
      pCanvas.setAttribute('height', String(ph));
      pCanvas.style.width = '100%';
      pCanvas.style.height = '100%';
      if (pCtx) {
        pCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
    }
    const target = desiredParticleCount();
    while (particles.length < target) particles.push(spawnParticle(true));
    if (particles.length > target) particles.length = target;
  }

  function stopLoop() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  function renderFrame(ts) {
    if (!fxEnabled || document.hidden) {
      rafId = 0;
      return;
    }
    if ((window.innerWidth && window.innerWidth !== width) || (window.innerHeight && window.innerHeight !== height)) {
      resizeCanvases();
    }
    const elapsed = (ts - startTs) * 0.001;
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';

    // Smooth pointer lerp
    mouseX += (targetMouseX - mouseX) * 0.085;
    mouseY += (targetMouseY - mouseY) * 0.085;

    // 1) WebGL2 liquid refraction shader
    if (hasWebGL2 && gl && glProgram && glUniforms) {
      const gw = glCanvas.width;
      const gh = glCanvas.height;
      gl.uniform2f(glUniforms.res, gw, gh);
      gl.uniform2f(glUniforms.mouse, mouseX * glDpr, (height - mouseY) * glDpr);
      gl.uniform2f(glUniforms.click, clickX * glDpr, (height - clickY) * glDpr);
      gl.uniform1f(glUniforms.clickTime, clickSec);
      gl.uniform1f(glUniforms.time, elapsed);
      gl.uniform1f(glUniforms.theme, isLight ? 1.0 : 0.0);
      gl.uniform1f(glUniforms.palette, moodIndex(shaderMood));
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    // 2) 3D Depth Parallax Particle Nebula
    if (pCtx) {
      pCtx.clearRect(0, 0, width, height);
      const pxNorm = (mouseX / Math.max(width, 1) - 0.5) * 2;
      const pyNorm = (mouseY / Math.max(height, 1) - 0.5) * 2;
      const linkColor = isLight
        ? (shaderMood === 'emerald' ? 'rgba(13, 148, 136, ' : shaderMood === 'cyber' ? 'rgba(168, 85, 247, ' : 'rgba(99, 102, 241, ')
        : (shaderMood === 'emerald' ? 'rgba(45, 212, 191, ' : shaderMood === 'cyber' ? 'rgba(216, 180, 254, ' : 'rgba(148, 163, 255, ');

      const drawn = [];
      for (let i = 0; i < particles.length; i += 1) {
        const pt = particles[i];
        pt.phase += pt.wobbleFreq * 16;
        pt.x += pt.vx + Math.sin(pt.phase) * pt.wobbleAmp * 0.25;
        pt.y += pt.vy;

        // Click shockwave impulse
        for (let w = burstWaves.length - 1; w >= 0; w -= 1) {
          const bw = burstWaves[w];
          const dxB = pt.x - bw.x;
          const dyB = pt.y - bw.y;
          const dB = Math.sqrt(dxB * dxB + dyB * dyB) || 1;
          const ringDist = Math.abs(dB - bw.r);
          if (ringDist < 38) {
            const kick = (1 - ringDist / 38) * bw.power * pt.z;
            pt.x += (dxB / dB) * kick;
            pt.y += (dyB / dB) * kick;
          }
        }

        // Mouse repulsion vortex
        if (pointerInside) {
          const dx = pt.x - mouseX;
          const dy = pt.y - mouseY;
          const distSq = dx * dx + dy * dy;
          const rad = 148 * pt.z;
          if (distSq > 0.1 && distSq < rad * rad) {
            const dist = Math.sqrt(distSq);
            const force = (1 - dist / rad) * 0.72 * pt.z;
            pt.x += (dx / dist) * force;
            pt.y += (dy / dist) * force;
          }
        }

        if (pt.y < -24) {
          pt.y = height + 18;
          pt.x = Math.random() * width;
        }
        if (pt.x < -24) pt.x = width + 18;
        if (pt.x > width + 24) pt.x = -18;

        // 3D Parallax projected position
        const sx = pt.x - pxNorm * 26 * pt.z;
        const sy = pt.y - pyNorm * 18 * pt.z;
        const twinkle = 0.62 + 0.38 * Math.sin(elapsed * 1.65 + pt.phase);
        const alpha = Math.max(0.05, Math.min(0.92, pt.baseAlpha * twinkle * (isLight ? 0.52 : 0.92)));

        const haloR = pt.r * 4.8;
        const grad = pCtx.createRadialGradient(sx, sy, 0, sx, sy, haloR);
        grad.addColorStop(0, `${pt.colorPrefix}${alpha.toFixed(3)})`);
        grad.addColorStop(0.35, `${pt.colorPrefix}${(alpha * 0.32).toFixed(3)})`);
        grad.addColorStop(1, `${pt.colorPrefix}0)`);
        pCtx.fillStyle = grad;
        pCtx.beginPath();
        pCtx.arc(sx, sy, haloR, 0, Math.PI * 2);
        pCtx.fill();

        pCtx.fillStyle = `${pt.colorPrefix}${Math.min(1, alpha * 1.45).toFixed(3)})`;
        pCtx.beginPath();
        pCtx.arc(sx, sy, Math.max(0.75, pt.r * 0.72), 0, Math.PI * 2);
        pCtx.fill();

        if (pt.z > 0.62) drawn.push({ sx, sy, z: pt.z, alpha });
      }

      // Prismatic foreground filaments
      const maxLink = 128;
      pCtx.lineWidth = 0.75;
      for (let i = 0; i < drawn.length; i += 1) {
        const a = drawn[i];
        for (let j = i + 1; j < drawn.length; j += 1) {
          const b = drawn[j];
          const dx = a.sx - b.sx;
          const dy = a.sy - b.sy;
          const d2 = dx * dx + dy * dy;
          if (d2 < maxLink * maxLink) {
            const d = Math.sqrt(d2);
            const la = (1 - d / maxLink) * 0.16 * (isLight ? 0.65 : 1.0);
            pCtx.strokeStyle = `${linkColor}${la.toFixed(3)})`;
            pCtx.beginPath();
            pCtx.moveTo(a.sx, a.sy);
            pCtx.lineTo(b.sx, b.sy);
            pCtx.stroke();
          }
        }
      }

      // Advance particle burst waves
      for (let w = burstWaves.length - 1; w >= 0; w -= 1) {
        const bw = burstWaves[w];
        bw.r += 9.5;
        bw.power *= 0.94;
        if (bw.r > Math.max(width, height) * 0.85 || bw.power < 0.08) {
          burstWaves.splice(w, 1);
        }
      }
    }

    rafId = requestAnimationFrame(renderFrame);
  }

  function startLoop() {
    if (!fxEnabled || document.hidden) {
      stopLoop();
      return;
    }
    resizeCanvases();
    if (!rafId) {
      rafId = requestAnimationFrame(renderFrame);
    }
  }

  function pulseAt(x, y) {
    clickX = x;
    clickY = y;
    clickSec = (performance.now() - startTs) * 0.001;
    burstWaves.push({ x, y, r: 8, power: 2.6 });
    if (burstWaves.length > 4) burstWaves.shift();
  }

  function spawnRippleOnButton(btn, ev) {
    if (!btn || !fxEnabled) return;
    const rect = btn.getBoundingClientRect();
    const size = Math.max(rect.width, rect.height) * 1.65;
    const ripple = document.createElement('span');
    ripple.className = 'ns-ripple';
    ripple.style.width = `${size}px`;
    ripple.style.height = `${size}px`;
    ripple.style.left = `${ev.clientX - rect.left - size / 2}px`;
    ripple.style.top = `${ev.clientY - rect.top - size / 2}px`;
    btn.appendChild(ripple);
    setTimeout(() => ripple.remove(), 680);
  }

  function injectDom() {
    let backdrop = document.getElementById('nsAmbientBackdrop');
    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.id = 'nsAmbientBackdrop';
      backdrop.className = 'ns-ambient-backdrop';
      backdrop.setAttribute('aria-hidden', 'true');
      backdrop.innerHTML = [
        '<canvas id="nsWebglCanvas" class="ns-webgl-canvas"></canvas>',
        '<div class="ns-aurora-orb orb-1"></div>',
        '<div class="ns-aurora-orb orb-2"></div>',
        '<div class="ns-aurora-orb orb-3"></div>',
        '<canvas id="nsParticleCanvas" class="ns-particle-canvas"></canvas>',
        '<div class="ns-ambient-vignette"></div>',
      ].join('');
      document.body.prepend(backdrop);
    }
    glCanvas = document.getElementById('nsWebglCanvas');
    pCanvas = document.getElementById('nsParticleCanvas');
    pCtx = pCanvas ? pCanvas.getContext('2d') : null;
    hasWebGL2 = initWebGL2();
    backdrop.classList.toggle('has-webgl2', hasWebGL2);
  }

  function applyBodyClass() {
    document.body.classList.toggle('fx-reduced', !fxEnabled);
    document.body.dataset.shaderMood = shaderMood;
    for (const btn of boundToggleButtons) {
      updateButtonVisual(btn);
    }
    window.dispatchEvent(new CustomEvent('novel-studio:shader-mood-changed', { detail: { mood: shaderMood, fxEnabled } }));
  }

  function updateButtonVisual(btn) {
    if (!btn) return;
    btn.classList.toggle('is-fx-on', fxEnabled);
    btn.setAttribute('aria-pressed', String(fxEnabled));
    btn.title = fxEnabled
      ? '当前已开启 WebGL2 液体玻璃与 3D 粒子（点击切到极简模式）'
      : '当前为极简模式（点击开启 WebGL2 液体玻璃与 3D 粒子）';
    const ic = btn.querySelector('.tb-ic');
    const lb = btn.querySelector('.tb-lb');
    if (ic && lb) {
      ic.textContent = fxEnabled ? '✨' : '◌';
      lb.textContent = fxEnabled ? '特效' : '极简';
    } else {
      btn.textContent = fxEnabled ? '✨ 特效' : '◌ 极简';
    }
  }

  function resetTilt(el) {
    if (!el) return;
    el.style.removeProperty('--rx');
    el.style.removeProperty('--ry');
    el.classList.remove('ns-tilt-active');
  }

  function flushPointer() {
    pointerRaf = 0;
    const ev = pendingEv;
    pendingEv = null;
    if (!ev || !fxEnabled) return;
    targetMouseX = ev.clientX;
    targetMouseY = ev.clientY;
    pointerInside = true;

    const target = ev.target && typeof ev.target.closest === 'function' ? ev.target : null;
    const sheenEl = target ? target.closest(SHEEN_SELECTOR) : null;
    if (lastGlowEl && lastGlowEl !== sheenEl) {
      lastGlowEl.classList.remove('ns-sheen-active');
    }
    lastGlowEl = sheenEl;
    if (sheenEl) {
      const r = sheenEl.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        const px = Math.max(0, Math.min(100, ((ev.clientX - r.left) / r.width) * 100));
        const py = Math.max(0, Math.min(100, ((ev.clientY - r.top) / r.height) * 100));
        sheenEl.style.setProperty('--gx', `${px.toFixed(1)}%`);
        sheenEl.style.setProperty('--gy', `${py.toFixed(1)}%`);
        sheenEl.classList.add('ns-sheen-active');
      }
    }

    const tiltEl = target ? target.closest(TILT_SELECTOR) : null;
    if (lastTiltEl && lastTiltEl !== tiltEl) {
      resetTilt(lastTiltEl);
    }
    lastTiltEl = tiltEl;
    if (tiltEl) {
      const r = tiltEl.getBoundingClientRect();
      if (r.width > 40 && r.height > 40) {
        const nx = (ev.clientX - r.left) / r.width - 0.5;
        const ny = (ev.clientY - r.top) / r.height - 0.5;
        const maxDeg = tiltEl.classList.contains('bento-card') ? 4.2 : 3.0;
        tiltEl.style.setProperty('--rx', `${(-ny * maxDeg * 2).toFixed(2)}deg`);
        tiltEl.style.setProperty('--ry', `${(nx * maxDeg * 2).toFixed(2)}deg`);
        tiltEl.classList.add('ns-tilt-active');
      }
    }
  }

  function bindGlobalEvents() {
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(resizeCanvases, 100);
    }, { passive: true });

    window.addEventListener('pointermove', (ev) => {
      pendingEv = ev;
      if (!pointerRaf) pointerRaf = requestAnimationFrame(flushPointer);
    }, { passive: true });

    window.addEventListener('pointerdown', (ev) => {
      if (!fxEnabled) return;
      pulseAt(ev.clientX, ev.clientY);
      const btn = ev.target && typeof ev.target.closest === 'function'
        ? ev.target.closest('.btn-primary, .hero-cta-btn, .bento-action-btn')
        : null;
      if (btn) spawnRippleOnButton(btn, ev);
    }, { passive: true });

    window.addEventListener('pointerleave', () => {
      pointerInside = false;
      if (lastGlowEl) {
        lastGlowEl.classList.remove('ns-sheen-active');
        lastGlowEl = null;
      }
      if (lastTiltEl) {
        resetTilt(lastTiltEl);
        lastTiltEl = null;
      }
    }, { passive: true });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopLoop();
      else startLoop();
    });
  }

  function init() {
    if (started || !document.body) return;
    started = true;
    injectDom();
    applyBodyClass();
    resizeCanvases();
    resetParticles();
    bindGlobalEvents();
    startLoop();
  }

  function setEnabled(next) {
    fxEnabled = Boolean(next);
    try {
      localStorage.setItem(FX_LS_KEY, fxEnabled ? '1' : '0');
    } catch {}
    applyBodyClass();
    if (fxEnabled) {
      if (!started) init();
      resizeCanvases();
      startLoop();
    } else {
      stopLoop();
      if (pCtx) pCtx.clearRect(0, 0, width, height);
      if (lastGlowEl) {
        lastGlowEl.classList.remove('ns-sheen-active');
        lastGlowEl = null;
      }
      if (lastTiltEl) {
        resetTilt(lastTiltEl);
        lastTiltEl = null;
      }
    }
    return fxEnabled;
  }

  function setMood(nextMood) {
    if (!VALID_MOODS.includes(nextMood)) return shaderMood;
    shaderMood = nextMood;
    try {
      localStorage.setItem(MOOD_LS_KEY, shaderMood);
    } catch {}
    resetParticles();
    applyBodyClass();
    pulseAt(width * 0.5, height * 0.42);
    return shaderMood;
  }

  function toggle() {
    return setEnabled(!fxEnabled);
  }

  function bindToggleButton(btn) {
    if (!btn) return;
    if (!boundToggleButtons.includes(btn)) {
      boundToggleButtons.push(btn);
      btn.addEventListener('click', () => {
        const on = toggle();
        if (typeof window.showToast === 'function') {
          window.showToast(
            on ? '✨ 已开启 WebGL2 液体玻璃与 3D 粒子特效' : '已切换为极简省电模式（静态玻璃界面）',
            'info',
          );
        }
      });
    }
    updateButtonVisual(btn);
  }

  window.NovelAmbientFx = {
    MOOD_LABELS,
    isEnabled: () => fxEnabled,
    setEnabled,
    toggle,
    bindToggleButton,
    getMood: () => shaderMood,
    setMood,
    pulseAt,
    hasWebGL2: () => hasWebGL2,
    refreshTheme: () => {
      resetParticles();
      if (fxEnabled) startLoop();
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
