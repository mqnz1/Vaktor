// =============================================================
// Logo "liquid glass" do Vaktor — WebGL2 puro, sem React/Tailwind.
// SDF (TinySDF), refração de Snell, dispersão espectral em 20
// amostras, double bevel, sheen e física de mola. Fallback em CSS
// mask/SVG quando WebGL2 não existe ou prefers-reduced-motion ativo.
// =============================================================

export interface GlassLogoPreset {
  background: string;
  plateColor: string;
  logoColor: string;
  iconPlate: boolean;
  keepPlate: boolean;
}

export const DARK_PRESET: GlassLogoPreset = {
  background: '#0d0d0f',
  plateColor: '#141417',
  logoColor: '#ffffff',
  iconPlate: true,
  keepPlate: true,
};

export const VAKTOR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
<path fill="#ffffff" fill-rule="evenodd" d="M40 70h100l116 360 116-360h100L312 470H200L40 70Zm314-28h92L318 402l-56-16L354 42Z"/>
</svg>`;

export interface GlassLogoOptions {
  container: HTMLElement;
  svg?: string;
  preset?: GlassLogoPreset;
  size?: number;
  reducedMotion?: boolean;
}

export interface GlassLogoHandle {
  replay(): void;
  destroy(): void;
}

const VERTEX_SHADER = `#version 300 es
in vec2 aPosition;
out vec2 vUv;
void main() {
  vUv = aPosition * 0.5 + 0.5;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uSdf;
uniform float uTime;
uniform vec2 uTilt;
uniform vec3 uBackground;
uniform vec3 uPlate;
uniform vec3 uLogo;
uniform float uPlateOn;

float distanceAt(vec2 uv) {
  return texture(uSdf, clamp(uv, 0.001, 0.999)).r - 0.5;
}

vec3 backdrop(vec2 uv) {
  float glow = 1.0 - smoothstep(0.0, 0.95, length((uv - vec2(0.5, 0.42)) * vec2(1.0, 1.15)));
  vec3 color = uBackground + glow * vec3(0.035, 0.035, 0.045);
  float vignette = smoothstep(1.15, 0.2, length(uv - 0.5));
  return color * (0.86 + 0.14 * vignette);
}

void main() {
  vec2 uv = vUv;
  vec2 texel = vec2(1.0 / 512.0);
  float d = distanceAt(uv);
  float dx = distanceAt(uv + vec2(texel.x, 0.0)) - distanceAt(uv - vec2(texel.x, 0.0));
  float dy = distanceAt(uv + vec2(0.0, texel.y)) - distanceAt(uv - vec2(0.0, texel.y));
  vec3 normal = normalize(vec3(-dx * 26.0, -dy * 26.0, 1.0));

  float aa = max(fwidth(d) * 1.15, 0.0012);
  float glyph = smoothstep(-aa, aa, d);
  float plateD = max(d, abs(uv.x - 0.5) - 0.38) * 0.72;
  float plate = smoothstep(-aa, aa, -plateD) * uPlateOn;

  // Snell: direção refratada depende da normal e da inclinação da mola.
  vec2 incident = normalize(vec2(uTilt.x * 0.9 + 0.35, uTilt.y * 0.9 - 0.45));
  float eta = 1.0 / 1.45;
  vec2 refracted = refract(incident, normal, eta);
  if (length(refracted) < 0.001) refracted = incident;
  float wobble = sin(uTime * 1.15) * 0.004;
  vec2 baseOffset = refracted * 0.055 + uTilt * 0.018 + vec2(wobble, 0.0);

  // Dispersão espectral: 20 amostras de 380nm a 700nm.
  vec3 dispersed = vec3(0.0);
  for (int i = 0; i < 20; i++) {
    float t = float(i) / 19.0;
    float lambda = 380.0 + t * 320.0;
    float bend = 0.62 + (lambda - 380.0) / 320.0 * 0.55;
    vec3 sampleColor = backdrop(uv + baseOffset * bend);
    vec3 spectrum = vec3(
      smoothstep(560.0, 380.0, lambda),
      smoothstep(380.0, 540.0, lambda) * (1.0 - smoothstep(580.0, 700.0, lambda)),
      smoothstep(500.0, 700.0, lambda)
    );
    dispersed += sampleColor * (0.55 + spectrum * 0.85);
  }
  dispersed /= 20.0;

  // Double bevel: dois anéis em distâncias diferentes da borda do SDF.
  float bevelOuter = smoothstep(0.014, 0.0, abs(d + 0.006));
  float bevelInner = smoothstep(0.008, 0.0, abs(d - 0.015));
  float sheen = pow(max(dot(normal, normalize(vec3(-0.35, 0.55, 0.75))), 0.0), 9.0);
  float rim = pow(1.0 - abs(normal.z), 2.5);

  vec3 glass = mix(uPlate, dispersed, 0.58) + bevelOuter * 0.20 + bevelInner * 0.12;
  glass += sheen * 0.18 + rim * 0.06;

  vec3 color = backdrop(uv);
  color = mix(color, mix(uPlate, glass, 0.92), plate);
  float logoMask = texture(uSdf, clamp(uv, 0.001, 0.999)).g;
  color = mix(color, uLogo * (0.88 + sheen * 0.12), logoMask * 0.94);
  fragColor = vec4(color, 1.0);
}`;

function hexToRgb(hex: string): [number, number, number] {
  const value = hex.replace('#', '').trim();
  const full = value.length === 3
    ? value.split('').map(char => char + char).join('')
    : value.padEnd(6, '0').slice(0, 6);
  const number = Number.parseInt(full, 16);
  return [
    ((number >> 16) & 255) / 255,
    ((number >> 8) & 255) / 255,
    (number & 255) / 255,
  ];
}

/** TinySDF: transformada de distância por chamfer em duas passagens. */
export function buildSdf(alpha: Uint8ClampedArray, width: number, height: number, spread = 24): Uint8Array {
  const size = width * height;
  const inside = new Uint8Array(size);
  for (let index = 0; index < size; index++) inside[index] = alpha[index * 4 + 3]! > 127 ? 1 : 0;

  const big = spread * 4;
  const distIn = new Float32Array(size).fill(big);
  const distOut = new Float32Array(size).fill(big);
  for (let index = 0; index < size; index++) {
    if (inside[index]) distOut[index] = 0;
    else distIn[index] = 0;
  }

  const chamfer = (field: Float32Array): void => {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const index = y * width + x;
        let value = field[index]!;
        if (x > 0) value = Math.min(value, field[index - 1]! + 1);
        if (y > 0) {
          value = Math.min(value, field[index - width]! + 1);
          if (x > 0) value = Math.min(value, field[index - width - 1]! + 1.4142);
          if (x < width - 1) value = Math.min(value, field[index - width + 1]! + 1.4142);
        }
        field[index] = value;
      }
    }
    for (let y = height - 1; y >= 0; y--) {
      for (let x = width - 1; x >= 0; x--) {
        const index = y * width + x;
        let value = field[index]!;
        if (x < width - 1) value = Math.min(value, field[index + 1]! + 1);
        if (y < height - 1) {
          value = Math.min(value, field[index + width]! + 1);
          if (x > 0) value = Math.min(value, field[index + width - 1]! + 1.4142);
          if (x < width - 1) value = Math.min(value, field[index + width + 1]! + 1.4142);
        }
        field[index] = value;
      }
    }
  };
  chamfer(distIn);
  chamfer(distOut);

  const output = new Uint8Array(size * 4);
  for (let index = 0; index < size; index++) {
    const signed = inside[index] ? distIn[index]! : -distOut[index]!;
    output[index * 4] = Math.round(Math.max(0, Math.min(1, 0.5 + signed / (spread * 2))) * 255);
    output[index * 4 + 1] = inside[index] ? 255 : 0;
    output[index * 4 + 2] = 0;
    output[index * 4 + 3] = 255;
  }
  return output;
}

/** Ajusta o SVG a uma textura quadrada mantendo a proporção. */
export function fitToTexture(image: HTMLImageElement, canvas: HTMLCanvasElement, size: number): void {
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;
  ctx.clearRect(0, 0, size, size);
  const sourceWidth = image.naturalWidth || size;
  const sourceHeight = image.naturalHeight || size;
  const scale = Math.min(size / sourceWidth, size / sourceHeight) * 0.86;
  const width = sourceWidth * scale;
  const height = sourceHeight * scale;
  ctx.drawImage(image, (size - width) / 2, (size - height) / 2, width, height);
}

function bitmapFromSvg(svg: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('SVG do logo não pôde ser rasterizado'));
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  });
}

function fallback(container: HTMLElement, preset: GlassLogoPreset, size: number): GlassLogoHandle {
  container.replaceChildren();
  const holder = document.createElement('div');
  holder.className = 'glass-logo-fallback';
  holder.style.width = `${size}px`;
  holder.style.height = `${size}px`;
  holder.style.background = preset.background;
  const plate = document.createElement('div');
  plate.className = 'glass-logo-fallback-plate';
  plate.style.background = preset.plateColor;
  const image = document.createElement('img');
  image.src = './logo.png';
  image.alt = 'Vaktor';
  image.draggable = false;
  image.style.width = '68%';
  image.style.height = '68%';
  image.style.objectFit = 'contain';
  image.style.filter = `drop-shadow(0 6px 18px rgba(0,0,0,.55))`;
  plate.append(image);
  holder.append(plate);
  container.append(holder);
  const replay = (): void => {
    holder.classList.remove('replay');
    void holder.offsetWidth;
    holder.classList.add('replay');
  };
  replay();
  return {
    replay,
    destroy: () => holder.remove(),
  };
}

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

export function mountGlassLogo(options: GlassLogoOptions): GlassLogoHandle {
  const preset = options.preset ?? DARK_PRESET;
  const size = Math.max(96, Math.floor(options.size ?? 184));
  const reduced =
    options.reducedMotion
    ?? (typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  const canvas = document.createElement('canvas');
  canvas.className = 'glass-logo-canvas';
  canvas.width = size;
  canvas.height = size;
  canvas.setAttribute('aria-label', 'Vaktor');
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: true, premultipliedAlpha: false });
  if (!gl) return fallback(options.container, preset, size);

  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
  const program = gl.createProgram();
  if (!vertex || !fragment || !program) return fallback(options.container, preset, size);
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return fallback(options.container, preset, size);
  gl.useProgram(program);

  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW,
  );
  const position = gl.getAttribLocation(program, 'aPosition');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

  const texture = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(
    gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
    new Uint8Array([0, 0, 0, 255]),
  );

  const uniforms = {
    sdf: gl.getUniformLocation(program, 'uSdf'),
    time: gl.getUniformLocation(program, 'uTime'),
    tilt: gl.getUniformLocation(program, 'uTilt'),
    background: gl.getUniformLocation(program, 'uBackground'),
    plate: gl.getUniformLocation(program, 'uPlate'),
    logo: gl.getUniformLocation(program, 'uLogo'),
    plateOn: gl.getUniformLocation(program, 'uPlateOn'),
  };
  gl.uniform1i(uniforms.sdf, 0);
  gl.uniform3fv(uniforms.background, hexToRgb(preset.background));
  gl.uniform3fv(uniforms.plate, hexToRgb(preset.plateColor));
  gl.uniform3fv(uniforms.logo, hexToRgb(preset.logoColor));
  gl.uniform1f(uniforms.plateOn, preset.iconPlate && preset.keepPlate ? 1 : 0);

  options.container.replaceChildren(canvas);
  let disposed = false;
  let frame = 0;
  let startTime = performance.now();
  let lastTime = startTime;
  const tilt = { x: 0, y: 0 };
  const velocity = { x: 0, y: 0 };
  const target = { x: 0, y: 0 };

  const onPointer = (event: PointerEvent): void => {
    if (reduced) return;
    const rect = canvas.getBoundingClientRect();
    target.x = ((event.clientX - rect.left) / Math.max(1, rect.width) - 0.5) * 2;
    target.y = ((event.clientY - rect.top) / Math.max(1, rect.height) - 0.5) * -2;
  };
  const onLeave = (): void => {
    target.x = 0;
    target.y = 0;
  };
  canvas.addEventListener('pointermove', onPointer);
  canvas.addEventListener('pointerleave', onLeave);

  void bitmapFromSvg(options.svg ?? VAKTOR_SVG).then(image => {
    if (disposed) return;
    const source = document.createElement('canvas');
    fitToTexture(image, source, 512);
    const ctx = source.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    const pixels = ctx.getImageData(0, 0, 512, 512);
    const sdf = buildSdf(pixels.data, 512, 512, 28);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 512, 512, 0, gl.RGBA, gl.UNSIGNED_BYTE, sdf);
  }).catch(() => {
    if (!disposed) options.container.replaceChildren();
    if (!disposed) fallback(options.container, preset, size);
  });

  const render = (now: number): void => {
    if (disposed) return;
    const delta = Math.min(0.04, Math.max(0.001, (now - lastTime) / 1000));
    lastTime = now;
    // Mola: aceleração proporcional ao deslocamento + amortecimento.
    velocity.x += (target.x - tilt.x) * 42 * delta;
    velocity.y += (target.y - tilt.y) * 42 * delta;
    velocity.x *= Math.pow(0.0025, delta);
    velocity.y *= Math.pow(0.0025, delta);
    tilt.x += velocity.x * delta;
    tilt.y += velocity.y * delta;

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform1f(uniforms.time, reduced ? 0 : (now - startTime) / 1000);
    gl.uniform2f(uniforms.tilt, tilt.x, tilt.y);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    frame = requestAnimationFrame(render);
  };
  frame = requestAnimationFrame(render);

  return {
    replay(): void {
      startTime = performance.now();
      velocity.x = 0;
      velocity.y = 0;
      tilt.x = 0;
      tilt.y = 0;
      target.x = 0.42;
      target.y = -0.36;
    },
    destroy(): void {
      disposed = true;
      cancelAnimationFrame(frame);
      canvas.removeEventListener('pointermove', onPointer);
      canvas.removeEventListener('pointerleave', onLeave);
      gl.deleteTexture(texture);
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
      canvas.remove();
    },
  };
}
