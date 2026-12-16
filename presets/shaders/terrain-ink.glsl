// Contour ink · 等高线 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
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

    vec2 q = p * 2.2 + vec2(0.045 * u_time,0.0);
    float terrain = noise(q) + 0.43 * noise(q * 1.91) + 0.11 * noise(q * 4.1);
    float level = 18.0 * terrain;
    float distanceToLine = abs(fract(level) - 0.5);
    float width = 26.0 / u_resolution.y;
    float ridge = 1.0 - smoothstep(width, width * 2.5, distanceToLine);
    vec3 ink = mod(floor(level), 5.0) < 0.5 ? vec3(0.77,0.28,0.13) : vec3(0.09,0.28,0.26);
    vec3 paper = vec3(0.95,0.93,0.88) + 0.037 * hash21(gl_FragCoord.xy);
    gl_FragColor = vec4(mix(paper,ink,ridge),1.0);
}
