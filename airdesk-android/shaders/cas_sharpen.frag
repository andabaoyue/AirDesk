#include <flutter/runtime_effect.glsl>

uniform vec2 uSize;
uniform float uSharpness;
uniform sampler2D uTexture;

out vec4 fragColor;

void main() {
  vec2 safeSize = max(uSize, vec2(1.0));
  vec2 uv = FlutterFragCoord().xy / safeSize;
  #ifdef IMPELLER_TARGET_OPENGLES
  uv.y = 1.0 - uv.y;
  #endif
  vec2 px = 1.0 / safeSize;
  vec4 center = texture(uTexture, uv);
  vec3 b = texture(uTexture, uv + vec2(0.0, -px.y)).rgb;
  vec3 d = texture(uTexture, uv + vec2(-px.x, 0.0)).rgb;
  vec3 e = center.rgb;
  vec3 f = texture(uTexture, uv + vec2(px.x, 0.0)).rgb;
  vec3 h = texture(uTexture, uv + vec2(0.0, px.y)).rgb;

  vec3 mn = min(e, min(min(b, d), min(f, h)));
  vec3 mx = max(e, max(max(b, d), max(f, h)));
  vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-5)), 0.0, 1.0));
  float peak = uSharpness <= 0.001 ? 0.0 : -1.0 / mix(8.0, 5.0, clamp(uSharpness, 0.0, 1.0));
  vec3 w = amp * peak;
  vec3 outRgb = clamp((e + (b + d + f + h) * w) / (1.0 + 4.0 * w), 0.0, 1.0);
  fragColor = vec4(outRgb, center.a);
}
