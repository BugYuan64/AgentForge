shader_type spatial;
// SPDX-License-Identifier: MIT

uniform vec4 base_color : source_color = vec4(1.0);
uniform vec4 flash_color : source_color = vec4(1.0);
uniform float flash_amount : hint_range(0.0, 1.0) = 0.0;
uniform float emission_strength : hint_range(0.0, 4.0) = 1.0;

void fragment() {
	float amount = flash_amount * flash_color.a;
	ALBEDO = mix(base_color.rgb, flash_color.rgb, amount);
	EMISSION = flash_color.rgb * amount * emission_strength;
}
