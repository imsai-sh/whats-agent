#include <metal_stdlib>
#include <SwiftUI/SwiftUI_Metal.h>
using namespace metal;

static float hash21(float2 p) {
    p = fract(p * float2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
}

// 从屏幕上方打下来的一束柔光。普通渐变在暗部会出现一条条色带，所以在这里算，并加一点点噪点
[[ stitchable ]] half4 toplight(float2 pos, half4 base, float2 size, float t, half4 tint, float power) {
    float2 d = pos / size.x - float2(0.5 + 0.08 * sin(t * 0.3), -0.35);
    float light = exp(-dot(d * float2(0.8, 1.0), d * float2(0.8, 1.0)) * 1.5) * power * (1.0 + 0.1 * sin(t * 0.7));
    half3 rgb = mix(base.rgb, tint.rgb, half(light));
    rgb += half((hash21(pos) - 0.5) / 128.0);
    return half4(rgb, 1);
}
