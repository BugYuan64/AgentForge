shader_type spatial;
render_mode diffuse_toon, specular_toon, cull_back;

uniform vec4 albedo_color : source_color = vec4(0.92, 0.25, 0.2, 1.0);
uniform vec4 shadow_tint : source_color = vec4(0.24, 0.14, 0.28, 1.0);
uniform vec4 rim_color : source_color = vec4(1.0, 0.92, 0.72, 1.0);
uniform float band_cut : hint_range(0.05, 0.95) = 0.42;
uniform float band_softness : hint_range(0.005, 0.2) = 0.04;
uniform float rim_power : hint_range(1.0, 8.0) = 3.2;
uniform float rim_strength : hint_range(0.0, 1.5) = 0.55;

void fragment() {
	ALBEDO = albedo_color.rgb;
	ROUGHNESS = 0.75;
	METALLIC = 0.05;
}

void light() {
	float ndl = dot(NORMAL, LIGHT);
	float band = smoothstep(band_cut - band_softness, band_cut + band_softness, ndl * ATTENUATION);
	vec3 lit = mix(ALBEDO * shadow_tint.rgb, ALBEDO, band);
	float fresnel = pow(1.0 - clamp(dot(NORMAL, VIEW), 0.0, 1.0), rim_power);
	vec3 rim = rim_color.rgb * fresnel * rim_strength * band;
	DIFFUSE_LIGHT += (lit + rim) * LIGHT_COLOR;
}
