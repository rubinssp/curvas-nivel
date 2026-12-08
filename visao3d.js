/* Curvas de Nível — aba de visualização 3D (Three.js)
 * Usa o mesmo grid de altitudes e as mesmas curvas calculadas na aba Mapa.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const C = window.Curvas;
const $ = (id) => document.getElementById(id);
const host = $('v3d');

const URL_SAT = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
const MAX_LADO = 350;          // nós por lado da malha 3D
const OFFSET_CURVA = 0.4;      // m acima da superfície da malha (antes do exagero)

let renderer, scene, camera, controls, grupo, malha, linhas, norte;
let visivel = false, versaoAtual = -1, rafId = 0;
let estado = null;             // { base, relevo, tamanho, mpp, texSat, temCores }

// ---------- Inicialização ----------
function iniciar() {
  renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setClearColor(0x000000, 0);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  host.insertBefore(renderer.domElement, host.firstChild);

  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(45, 1, 1, 100000);
  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.maxPolarAngle = Math.PI * 0.495;   // não passa por baixo do terreno
  controls.screenSpacePanning = false;
  controls.autoRotateSpeed = 0.8;

  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a7a60, 1.1));
  const sol = new THREE.DirectionalLight(0xffffff, 1.6);
  // sol de noroeste (azimute 315°, 45° de elevação) — norte é -Z
  sol.position.set(-1, 1.4, -1);
  scene.add(sol);

  grupo = new THREE.Group();
  scene.add(grupo);

  // seta do norte
  norte = document.createElement('div');
  norte.title = 'Norte';
  norte.style.cssText = 'position:absolute;right:12px;top:12px;width:40px;height:40px;border-radius:50%;background:rgba(255,255,255,.9);box-shadow:0 1px 4px rgba(0,0,0,.3);display:none;z-index:5';
  norte.innerHTML = '<svg viewBox="0 0 40 40" width="40" height="40"><g id="setaN"><path d="M20 5 L26 22 L20 19 L14 22 Z" fill="#c0392b"/><path d="M20 35 L26 22 L20 25 L14 22 Z" fill="#999"/></g></svg><span style="position:absolute;left:0;right:0;top:-2px;text-align:center;font:700 10px system-ui">N</span>';
  host.appendChild(norte);

  new ResizeObserver(redimensionar).observe(host);

  $('exag3d').onchange = aplicarExagero;
  $('tex3d').onchange = aplicarSuperficie;
  $('curvas3d').onchange = () => { if (linhas) linhas.visible = $('curvas3d').checked; };
  $('giro3d').onchange = () => { controls.autoRotate = $('giro3d').checked; };
  $('reset3d').onclick = enquadrar;
  $('png3d').onclick = salvarPng;
}

function redimensionar() {
  const w = host.clientWidth, h = host.clientHeight;
  if (!w || !h) return;
  renderer.setSize(w, h, false);
  renderer.domElement.style.width = w + 'px';
  renderer.domElement.style.height = h + 'px';
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}

function loop() {
  if (!visivel) return;
  rafId = requestAnimationFrame(loop);
  controls.update();
  renderer.render(scene, camera);
  if (norte) {
    const az = controls.getAzimuthalAngle();       // 0 = olhando para -Z (norte)
    const g = norte.querySelector('#setaN');
    if (g) g.setAttribute('transform', 'rotate(' + (az * 180 / Math.PI).toFixed(1) + ' 20 20)');
  }
}

// ---------- Construção da cena ----------
function limparCena() {
  [malha, linhas].forEach((o) => {
    if (!o) return;
    grupo.remove(o);
    o.geometry.dispose();
    (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => { if (m.map) m.map.dispose(); m.dispose(); });
  });
  if (estado && estado.texSat) estado.texSat.dispose();
  malha = linhas = null;
}

function rampaAltitude(t) {
  // verde → amarelo → laranja → marrom → branco
  const p = [[0, [0.18, 0.45, 0.22]], [0.3, [0.55, 0.70, 0.30]], [0.55, [0.93, 0.85, 0.45]], [0.8, [0.72, 0.48, 0.28]], [1, [0.95, 0.93, 0.90]]];
  for (let i = 1; i < p.length; i++) {
    if (t <= p[i][0]) {
      const a = p[i - 1], b = p[i], f = (t - a[0]) / (b[0] - a[0]);
      return [0, 1, 2].map((k) => a[1][k] + f * (b[1][k] - a[1][k]));
    }
  }
  return p[p.length - 1][1];
}

async function construir(d) {
  limparCena();
  const g = d.g, poly = d.polyGrid;
  $('msg3d').style.display = 'flex';
  $('msg3d').textContent = 'Montando o terreno 3D…';

  // recorte do grid no retângulo do polígono
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
  poly.forEach((p) => { bx0 = Math.min(bx0, p[0]); by0 = Math.min(by0, p[1]); bx1 = Math.max(bx1, p[0]); by1 = Math.max(by1, p[1]); });
  const i0 = Math.max(0, Math.floor(bx0) - 1), i1 = Math.min(g.w - 1, Math.ceil(bx1) + 1);
  const j0 = Math.max(0, Math.floor(by0) - 1), j1 = Math.min(g.h - 1, Math.ceil(by1) + 1);
  const passo = Math.max(1, Math.ceil(Math.max(i1 - i0, j1 - j0) / MAX_LADO));
  const cols = [], rows = [];
  for (let i = i0; i < i1; i += passo) cols.push(i); cols.push(i1);
  for (let j = j0; j < j1; j += passo) rows.push(j); rows.push(j1);
  const nx = cols.length, ny = rows.length;

  const latC = C.pxToLat(g.gy0 + (by0 + by1) / 2 + 0.5, g.z);
  const mpp = 156543.03392 * Math.cos(latC * Math.PI / 180) / Math.pow(2, g.z);
  const ic = (bx0 + bx1) / 2, jc = (by0 + by1) / 2;
  const base = Math.floor(d.min);
  const relevo = Math.max(1, d.max - d.min);

  // vértices
  const pos = new Float32Array(nx * ny * 3), uv = new Float32Array(nx * ny * 2), cor = new Float32Array(nx * ny * 3);
  for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) {
    const k = r * nx + c, i = cols[c], j = rows[r], z = g.grid[j * g.w + i];
    pos[k * 3] = (i - ic) * mpp;
    pos[k * 3 + 1] = z - base;
    pos[k * 3 + 2] = (j - jc) * mpp;
    const rgb = rampaAltitude(Math.max(0, Math.min(1, (z - d.min) / relevo)));
    cor[k * 3] = rgb[0]; cor[k * 3 + 1] = rgb[1]; cor[k * 3 + 2] = rgb[2];
  }
  // triângulos cujo centro cai dentro do polígono
  const idx = [];
  const dentroCentro = (a, b, c) => C.dentro([
    (cols[a % nx] + cols[b % nx] + cols[c % nx]) / 3,
    (rows[Math.floor(a / nx)] + rows[Math.floor(b / nx)] + rows[Math.floor(c / nx)]) / 3], poly);
  for (let r = 0; r < ny - 1; r++) for (let c = 0; c < nx - 1; c++) {
    const a = r * nx + c, b = a + 1, e = a + nx, f = e + 1;
    if (dentroCentro(a, e, b)) idx.push(a, e, b);
    if (dentroCentro(b, e, f)) idx.push(b, e, f);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(cor, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();

  // imagem de satélite para a textura
  let texSat = null;
  try {
    const sat = await carregarSatelite(g, i0, i1, j0, j1);
    for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) {
      const k = r * nx + c;
      uv[k * 2] = ((g.gx0 + cols[c] + 0.5) * sat.f - sat.x0) / sat.w;
      uv[k * 2 + 1] = ((g.gy0 + rows[r] + 0.5) * sat.f - sat.y0) / sat.h;
    }
    texSat = new THREE.CanvasTexture(sat.canvas);
    texSat.flipY = false;
    texSat.colorSpace = THREE.SRGBColorSpace;
    texSat.anisotropy = renderer.capabilities.getMaxAnisotropy();
  } catch (e) {
    console.warn('Imagem de satélite indisponível no 3D:', e);
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));

  malha = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
    side: THREE.DoubleSide, roughness: 1, metalness: 0,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1
  }));
  grupo.add(malha);

  // curvas de nível em 3D, assentadas na superfície da malha (mesma triangulação a-e-b / b-e-f)
  const zN = (r, c) => pos[(r * nx + c) * 3 + 1];
  const achar = (arr, v, n) => { let k = Math.floor((v - arr[0]) / passo); k = Math.max(0, Math.min(n - 2, k)); while (k < n - 2 && v > arr[k + 1]) k++; while (k > 0 && v < arr[k]) k--; return k; };
  const alturaMalha = (x, y) => {
    const c = achar(cols, x, nx), r = achar(rows, y, ny);
    const fx = Math.max(0, Math.min(1, (x - cols[c]) / (cols[c + 1] - cols[c])));
    const fy = Math.max(0, Math.min(1, (y - rows[r]) / (rows[r + 1] - rows[r])));
    const za = zN(r, c), zb = zN(r, c + 1), ze = zN(r + 1, c), zf = zN(r + 1, c + 1);
    return fx + fy <= 1 ? za + fx * (zb - za) + fy * (ze - za) : zf + (1 - fx) * (ze - zf) + (1 - fy) * (zb - zf);
  };
  const seg = [], cores = [];
  d.curvas.forEach((cv) => {
    const m = cv.mestra ? 1 : 0;
    cv.linhas.forEach((l) => {
      const ys = l.map((p) => alturaMalha(p[0], p[1]) + OFFSET_CURVA);
      for (let n = 0; n < l.length - 1; n++) {
        seg.push((l[n][0] - ic) * mpp, ys[n], (l[n][1] - jc) * mpp, (l[n + 1][0] - ic) * mpp, ys[n + 1], (l[n + 1][1] - jc) * mpp);
        cores.push(m, m);
      }
    });
  });
  const lg = new THREE.BufferGeometry();
  lg.setAttribute('position', new THREE.Float32BufferAttribute(seg, 3));
  lg.userData.mestra = cores;           // 1 = mestra, por vértice
  lg.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(cores.length * 3), 3));
  linhas = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ vertexColors: true }));
  linhas.visible = $('curvas3d').checked;
  grupo.add(linhas);

  const tamanho = Math.max((i1 - i0) * mpp, (j1 - j0) * mpp);
  estado = { base, relevo, tamanho, mpp, texSat, temSat: !!texSat };
  const opSat = $('tex3d').querySelector('option[value=sat]');
  opSat.disabled = !texSat;
  if (!texSat && $('tex3d').value === 'sat') $('tex3d').value = 'hips';

  aplicarSuperficie();
  aplicarExagero();
  enquadrar();
  $('msg3d').style.display = 'none';
  $('ctl3d').style.display = 'flex';
  norte.style.display = 'block';
}

function carregarSatelite(g, i0, i1, j0, j1) {
  // zoom da imagem: até 2 níveis acima do grid, limitado a 64 tiles e 4096 px
  const px0 = g.gx0 + i0, px1 = g.gx0 + i1 + 1, py0 = g.gy0 + j0, py1 = g.gy0 + j1 + 1;
  let zi = Math.min(18, g.z + 2), f, tx0, tx1, ty0, ty1;
  for (; zi > g.z - 3; zi--) {
    f = Math.pow(2, zi - g.z);
    tx0 = Math.floor(px0 * f / 256); tx1 = Math.floor((px1 * f - 1) / 256);
    ty0 = Math.floor(py0 * f / 256); ty1 = Math.floor((py1 * f - 1) / 256);
    const nt = (tx1 - tx0 + 1) * (ty1 - ty0 + 1);
    if (nt <= 64 && (tx1 - tx0 + 1) * 256 <= 4096 && (ty1 - ty0 + 1) * 256 <= 4096) break;
  }
  const cv = document.createElement('canvas');
  cv.width = (tx1 - tx0 + 1) * 256; cv.height = (ty1 - ty0 + 1) * 256;
  const ctx = cv.getContext('2d');
  const tarefas = [];
  for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
    tarefas.push(new Promise((ok, falha) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => { ctx.drawImage(img, (tx - tx0) * 256, (ty - ty0) * 256); ok(); };
      img.onerror = () => falha(new Error('tile de satélite ' + zi + '/' + tx + '/' + ty));
      img.src = URL_SAT.replace('{z}', zi).replace('{x}', tx).replace('{y}', ty);
    }));
  }
  return Promise.all(tarefas).then(() => {
    ctx.getImageData(0, 0, 1, 1); // lança erro se o canvas ficou "contaminado" (sem CORS)
    return { canvas: cv, f: f, x0: tx0 * 256, y0: ty0 * 256, w: cv.width, h: cv.height };
  });
}

// ---------- Controles ----------
function aplicarExagero() {
  if (!grupo) return;
  grupo.scale.y = parseFloat($('exag3d').value) || 1;
}

function aplicarSuperficie() {
  if (!malha) return;
  const modo = $('tex3d').value, mat = malha.material;
  mat.map = modo === 'sat' ? estado.texSat : null;
  mat.vertexColors = modo === 'hips';
  mat.color.set(modo === 'cinza' ? 0xd9d6cf : 0xffffff);
  mat.needsUpdate = true;
  // cor das curvas conforme o fundo
  if (linhas) {
    const claro = modo === 'sat';
    const cm = new THREE.Color(claro ? 0xff8c1a : 0x6b3200), ci = new THREE.Color(claro ? 0xffe9a8 : 0x8a6a48);
    const ms = linhas.geometry.userData.mestra, c = linhas.geometry.getAttribute('color');
    for (let n = 0; n < ms.length; n++) { const k = ms[n] ? cm : ci; c.setXYZ(n, k.r, k.g, k.b); }
    c.needsUpdate = true;
  }
}

function enquadrar() {
  if (!estado) return;
  const t = estado.tamanho, exag = parseFloat($('exag3d').value) || 1;
  controls.target.set(0, estado.relevo * exag * 0.4, 0);
  // vista oblíqua a partir do sul-sudoeste
  camera.position.set(-t * 0.22, t * 0.48 + estado.relevo * exag, t * 0.62);
  camera.near = Math.max(0.5, t / 2000);
  camera.far = t * 30;
  camera.updateProjectionMatrix();
  controls.minDistance = t * 0.05;
  controls.maxDistance = t * 6;
  controls.update();
}

function salvarPng() {
  renderer.render(scene, camera);
  const src = renderer.domElement, out = document.createElement('canvas');
  out.width = src.width; out.height = src.height;
  const ctx = out.getContext('2d'), grad = ctx.createLinearGradient(0, 0, 0, out.height);
  grad.addColorStop(0, '#bcd3e6'); grad.addColorStop(1, '#eef2f4');
  ctx.fillStyle = grad; ctx.fillRect(0, 0, out.width, out.height); ctx.drawImage(src, 0, 0);
  out.toBlob((b) => {
    const a = document.createElement('a');
    const d = window.CurvasApp.dados();
    a.href = URL.createObjectURL(b);
    a.download = ((d && d.nome) || 'area').replace(/[^\w\-]+/g, '_') + '_3D.png';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }, 'image/png');
}

// ---------- API usada pela aba ----------
window.Visao3D = {
  async mostrar() {
    if (!renderer) iniciar();
    visivel = true;
    redimensionar();
    const d = window.CurvasApp && window.CurvasApp.dados();
    if (!d || !d.curvas) {
      limparCena(); estado = null; versaoAtual = -1;
      $('ctl3d').style.display = 'none'; norte.style.display = 'none';
      $('msg3d').style.display = 'flex';
      $('msg3d').textContent = 'Gere as curvas na aba Mapa para ver o terreno em 3D.';
    } else if (d.versao !== versaoAtual) {
      versaoAtual = d.versao;
      try { await construir(d); }
      catch (e) { console.error(e); $('msg3d').style.display = 'flex'; $('msg3d').textContent = 'Erro ao montar o 3D: ' + e.message; }
    }
    cancelAnimationFrame(rafId);
    loop();
  },
  ocultar() { visivel = false; cancelAnimationFrame(rafId); }
};

// se o usuário já estiver na aba 3D quando o módulo terminar de carregar
if (host.style.display === 'block') window.Visao3D.mostrar();
