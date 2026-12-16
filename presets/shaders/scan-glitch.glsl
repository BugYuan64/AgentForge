// Line sync · 数字故障 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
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
void main() {
    vec2 uv = gl_FragCoord.xy / u_resolution;
    // Preserve unmodified source and target, including alpha, at cut points.
    if (u_progress <= 0.0) { gl_FragColor = texture2D(u_from, uv); return; }
    if (u_progress >= 1.0) { gl_FragColor = texture2D(u_to, uv); return; }

    float tick = floor(u_time * 14.0);
    float stripe = floor(uv.y * 38.0);
    float bias = hash21(vec2(stripe,tick)) - 0.5;
    float front = 1.5 * u_progress - 0.25;
    float distanceToCut = uv.y - front + 0.37 * bias;
    float power = exp(-6.0 * abs(distanceToCut)) * sin(3.141593 * u_progress);
    vec2 sampleAt = vec2(fract(uv.x + power * 0.33 * bias),uv.y);
    vec4 color = mix(texture2D(u_to,sampleAt),texture2D(u_from,sampleAt),step(0.0,distanceToCut));
    color.rgb += power * vec3(0.1,0.18,0.17) * sin(uv.y * 680.0);
    gl_FragColor = color;
}
