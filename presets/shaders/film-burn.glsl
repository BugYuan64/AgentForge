// Film burn · 胶片灼烧 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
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
    // Preserve unmodified source and target, including alpha, at cut points.
    if (u_progress <= 0.0) { gl_FragColor = texture2D(u_from, uv); return; }
    if (u_progress >= 1.0) { gl_FragColor = texture2D(u_to, uv); return; }

    float offset = noise(uv * vec2(5.0,3.0) + 0.3 * u_time) * 0.24;
    float d = uv.x + offset - 1.64 * u_progress + 0.2;
    vec4 color = mix(texture2D(u_to,uv), texture2D(u_from,uv),smoothstep(-0.09,0.09,d));
    vec3 flame = vec3(exp(-6.0 * abs(d)),exp(-14.0 * abs(d)),exp(-37.0 * abs(d)));
    gl_FragColor = vec4(color.rgb + flame * 1.2 * sin(3.141593 * u_progress),color.a);
}
