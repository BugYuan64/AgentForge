// Prism slide · 棱镜错位 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
// Resolution in framebuffer pixels, time in seconds, progress in [0,1].
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform sampler2D u_from;
uniform sampler2D u_to;

void main() {
    vec2 uv = gl_FragCoord.xy / u_resolution;
    // Preserve unmodified source and target, including alpha, at cut points.
    if (u_progress <= 0.0) { gl_FragColor = texture2D(u_from, uv); return; }
    if (u_progress >= 1.0) { gl_FragColor = texture2D(u_to, uv); return; }

    float amount = 0.017 * sin(3.141593 * u_progress);
    float front = 1.3 * u_progress - 0.15;
    float edge = exp(-13.0 * abs(uv.x - front));
    vec2 shift = vec2(amount * edge, 0.0);
    vec4 outgoing = texture2D(u_from,clamp(uv + shift,0.0,1.0));
    vec4 incoming = texture2D(u_to,clamp(uv - shift,0.0,1.0));
    vec4 mask = smoothstep(vec4(-0.035),vec4(0.035), vec4(front - uv.x) + vec4(amount,0.0,-amount,0.0));
    gl_FragColor = mix(outgoing,incoming,mask);
}
