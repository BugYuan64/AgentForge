// Mist layers · 水墨远山 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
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

    float paper = hash21(gl_FragCoord.xy) - 0.5;
    vec3 color = mix(vec3(0.83,0.87,0.83), vec3(0.98,0.95,0.88),uv.y);
    float sun = 1.0 - smoothstep(0.066,0.068,length(p - vec2(0.11,0.195)));
    color = mix(color,vec3(0.81,0.21,0.13),sun);
    for (int i = 0; i < 5; ++i) {
        float layer = float(i);
        float x = p.x * 3.6 + u_time * (layer + 1.0) * 0.017 + 31.0 * layer;
        float hills = noise(vec2(x, layer)) + 0.29 * noise(vec2(x * 3.1,layer));
        float level = 0.24 * hills - layer * 0.122 - 0.07 + 0.006 * paper;
        float mist = exp(-8.0 * abs(p.y - level));
        vec3 ink = vec3(0.64,0.70,0.67) - layer*0.12 - mist*0.112;
        color = mix(color,ink,1.0 - smoothstep(level - 0.008,level + 0.004,p.y));
    }
    gl_FragColor = vec4(color + 0.054 * paper,1.0);
}
