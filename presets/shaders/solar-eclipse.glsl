// Penumbra · 日蚀 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
// Resolution in framebuffer pixels, time in seconds, progress in [0,1].
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;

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
    vec2 p = (uv - 0.5) * u_resolution / u_resolution.y;

    float radius = 0.302;
    float d = length(p);
    float angle = atan(p.y, p.x + 0.00001);
    float ray = 0.014 * noise(vec2(angle * 44.0, u_time * 0.5));
    vec2 light = 0.14 * vec2(cos(u_time * 0.6),sin(u_time * 0.6));
    float halo = exp(-7.0 * abs(length(p - light) - 0.18));
    float cusp = exp(-126.0 * abs(d - radius - ray * 0.5));
    float stars = smoothstep(0.996,1.0,hash21(floor(gl_FragCoord.xy * 0.75)));
    vec3 sky = vec3(0.02,0.023,0.06) + 0.46 * stars + vec3(1.5,0.61,0.16) * halo;
    vec3 disc = vec3(0.011,0.008,0.025) + 0.028 * halo;
    vec3 color = mix(disc, sky, smoothstep(radius - 0.002,radius + 0.002, d));
    gl_FragColor = vec4(color + vec3(1.0,0.79,0.50) * cusp * (0.15 + halo),1.0);
}
