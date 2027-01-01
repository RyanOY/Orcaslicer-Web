/* Low-poly proxy for orbiting only. The VAO isolates it from the instanced
   toolpath attributes. Two passes blend just the nearest surface, so the
   grid shows through without translucent faces piling up in arbitrary order. */
async function loadRotationShell(job, revision, signal) {
  const url = `/jobs/${encodeURIComponent(job)}/preview/shell?revision=${revision}`;
  const response = await fetch(url, {signal, priority:"low"});
  if (!response.ok || response.status === 204) return null;
  const data = await response.arrayBuffer();
  const bytes = data.byteLength - 24;
  if (signal.aborted || bytes <= 0 || bytes % 18 || bytes > 24576 * 18) return null;
  const pr = makeProg(`#version 300 es
    layout(location=0) in vec3 aPoint;
    uniform mat4 uVP;
    uniform vec3 uNormOrigin, uNormSpan;
    out vec3 pos, bary;
    void main() {
      pos = uNormOrigin + aPoint*uNormSpan;
      bary = vec3(0.0);
      bary[gl_VertexID % 3] = 1.0;
      gl_Position = uVP*vec4(pos,1.0);
    }`, `#version 300 es
    precision highp float;
    in vec3 pos, bary;
    uniform vec3 uCam;
    uniform float uZCur;
    uniform int uMode;
    out vec4 frag;
    void main() {
      vec3 n = normalize(cross(dFdx(pos), dFdy(pos)));
      float rim = pow(1.0-clamp(dot(n,normalize(uCam-pos)),0.0,1.0),2.0);
      float light = max(0.0,dot(n,normalize(vec3(-0.4,-0.35,0.86))));
      vec3 edge = smoothstep(vec3(0.0),fwidth(bary)*0.85,bary);
      float wire = 1.0-min(min(edge.x,edge.y),edge.z);
      float dz = pos.z-uZCur;
      float band = uMode == 2 ? 0.0 : 1.0-smoothstep(0.0,max(fwidth(pos.z)*1.65,0.04),abs(dz));
      vec3 base = mix(vec3(0.24,0.55,0.77),vec3(0.68,0.91,1.0),light);
      float alpha = 0.35 + light*0.15 + rim*0.30 + wire*0.12;
      if (uMode == 1 && dz>0.0) alpha *= 0.52;
      frag = vec4(mix(base+rim*0.2+wire*0.10,vec3(1.0,0.56,0.22),band),mix(alpha,1.0,band));
    }`);
  const vao = gl.createVertexArray(), buf = gl.createBuffer();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Uint16Array(data,24), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0,3,gl.UNSIGNED_SHORT,true,6,0);
  gl.bindVertexArray(null);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  gl.uniform3fv(pr.u.uNormOrigin, new Float32Array(data,0,3));
  gl.uniform3fv(pr.u.uNormSpan, new Float32Array(data,12,3));
  signal.addEventListener("abort", () => {
    gl.deleteBuffer(buf);
    gl.deleteVertexArray(vao);
    gl.deleteProgram(pr.p);
  }, {once:true});

  return (vp, eye, z, mode) => {
    gl.useProgram(pr.p);
    gl.uniformMatrix4fv(pr.u.uVP, false, vp);
    gl.uniform3fv(pr.u.uCam, eye);
    gl.uniform1f(pr.u.uZCur, z);
    gl.uniform1i(pr.u.uMode, mode === "all" ? 2 : mode === "accum" ? 1 : 0);
    gl.bindVertexArray(vao);
    gl.colorMask(false,false,false,false);
    gl.drawArrays(gl.TRIANGLES,0,bytes/6);
    gl.colorMask(true,true,true,true);
    gl.depthFunc(gl.EQUAL);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArrays(gl.TRIANGLES,0,bytes/6);
    gl.disable(gl.BLEND);
    gl.depthFunc(gl.LESS);
    gl.bindVertexArray(null);
    window.__stats = {tier:"shell", triangles:bytes/18, bytes, draws:2};
  };
}
