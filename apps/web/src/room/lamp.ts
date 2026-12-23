import * as THREE from 'three'

/** 一层楼从地面到上一层地面的高度，其中最上面的 SLAB 是上一层的楼板 */
export const STOREY = 4.1
export const SLAB = 0.32
/** 整栋楼最多几层 */
export const FLOORS = 8

const SLOTS = FLOORS + 1

/**
 * 每层顶上的一排灯。
 * 楼有很多层，给每层放一盏真的灯，画面会慢很多；这里按像素在哪一层，直接算出那层的灯照过来有多亮。
 * at 是各层地面的高度，power 是那层的灯有多亮。
 */
export const lamps = {
  at: { value: new Array<number>(SLOTS).fill(-1e4) },
  power: { value: new Array<number>(SLOTS).fill(0) },
  tint: { value: new THREE.Color('#ffe2bd') },
}

/** 让一种材质能被楼层的灯照到 */
export function lit<T extends THREE.Material>(m: T): T {
  m.onBeforeCompile = (s) => {
    s.uniforms.lampAt = lamps.at
    s.uniforms.lampPower = lamps.power
    s.uniforms.lampTint = lamps.tint
    s.vertexShader = s.vertexShader
      .replace('#include <common>', `#include <common>\nuniform float lampAt[${SLOTS}];\nuniform float lampPower[${SLOTS}];\nvarying vec3 vRoom;\nvarying float vLamp;`)
      .replace('#include <project_vertex>', /* glsl */ `#include <project_vertex>
        vec4 inRoom = vec4(transformed, 1.);
        #ifdef USE_INSTANCING
          inRoom = instanceMatrix * inRoom;
        #endif
        vRoom = (modelMatrix * inRoom).xyz;
        vLamp = 0.;
        float worldY = vRoom.y;
        for (int i = 0; i < ${SLOTS}; i++) {
          float h = worldY - lampAt[i];
          if (h > ${(-0.1).toFixed(2)} && h < ${(STOREY - SLAB + 0.02).toFixed(2)}) { vRoom.y = h; vLamp = lampPower[i]; }
        }`)
    s.fragmentShader = s.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec3 lampTint;\nvarying vec3 vRoom;\nvarying float vLamp;')
      .replace('#include <opaque_fragment>', /* glsl */ `
        if (vLamp > .001) {
          // 天花板上从左到右一整排灯，照得匀
          vec3 toLamp = vec3(clamp(vRoom.x, -6., 6.), 3.9, .4) - vRoom;
          float far = dot(toLamp, toLamp);
          float facing = dot(inverseTransformDirection(normal, viewMatrix), toLamp / sqrt(far));
          outgoingLight += diffuseColor.rgb * lampTint * vLamp * (max(facing * .75 + .25, 0.) + .12) / (1. + far * .045);
        }
        #include <opaque_fragment>`)
  }
  m.customProgramCacheKey = () => 'lit'
  return m
}
