// Paper tear wipe · 手工撕纸转场 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
// Resolution in framebuffer pixels, time in seconds, progress in [0,1].
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform sampler2D u_from;
uniform sampler2D u_to;

float hash21(vec2 p) {
    vec3 q = fract(vec3(p.xyx) * vec3(0.1039, 0.0979, 0.1121));
    q += dot(q, q.yzx + 21.31);
    return fract((q.x + q.y) * q.z);
}

float noise(vec2 p) {
    vec2 cell = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = mix(hash21(cell), hash21(cell + vec2(1.0, 0.0)), f.x);
    float b = mix(hash21(cell + vec2(0.0, 1.0)), hash21(cell + vec2(1.0)), f.x);
    return mix(a, b, f.y);
}

void main() {
    vec2 uv = gl_FragCoord.xy / u_resolution;
    if (u_progress <= 0.0) { gl_FragColor = texture2D(u_from, uv); return; }
    if (u_progress >= 1.0) { gl_FragColor = texture2D(u_to, uv); return; }

    float tear = noise(vec2(uv.y * 18.0, 1.7)) * 0.08 + noise(vec2(uv.y * 54.0, 5.3)) * 0.035;
    float edge = u_progress * 1.24 - 0.12 + tear;
    float mask = smoothstep(edge - 0.012, edge + 0.012, uv.x);
    float fiber = smoothstep(edge - 0.038, edge - 0.008, uv.x) * (1.0 - smoothstep(edge - 0.006, edge + 0.014, uv.x));
    float shadow = smoothstep(edge + 0.004, edge + 0.042, uv.x) * (1.0 - smoothstep(edge + 0.042, edge + 0.068, uv.x));
    vec4 base = mix(texture2D(u_to, uv), texture2D(u_from, uv), mask);
    vec3 fiberCol = vec3(0.95, 0.90, 0.78);
    vec3 outCol = mix(base.rgb * (1.0 - shadow * 0.35), fiberCol, fiber * 0.92);
    gl_FragColor = vec4(outCol, base.a);
}
