// engine.js — lõi WebGL2, 1 pass shader: sáng/tối, màu, HSL, dehaze, chi tiết, 3D LUT, vignette, hạt phim.
// Ngoài hợp đồng adj (tùy chọn, thiếu = 0): adj.dehaze (-100..100) và adj.hsl (24 số: 8 dải × [hue,sat,lum], -100..100;
// dải: đỏ, cam, vàng, lục, lục lam, lam, tím, hồng tím). Vignette: âm = tối góc, dương = sáng góc.
// Tùy chọn createEngine: maxSize (cạnh dài tối đa của texture nguồn), preserveDrawingBuffer (cần khi toBlob/toDataURL bất đồng bộ),
// loseContextOnDestroy (chỉ bật cho canvas ẩn dùng 1 lần), keepSource (giữ bản sao ảnh nguồn để tự khôi phục khi mất context),
// onContextRestored (gọi sau khi khôi phục xong). Bản xuất ảnh gốc nên dùng
// {maxSize:16384, keepSource:false, preserveDrawingBuffer:true, loseContextOnDestroy:true}.

const VS=`#version 300 es
in vec2 p;out vec2 q;
void main(){q=vec2(p.x,-p.y)*.5+.5;gl_Position=vec4(p,0.,1.);}`;

const FS=`#version 300 es
precision highp float;precision highp sampler2D;precision highp sampler3D;
in vec2 q;out vec4 o;
uniform sampler2D u_img;uniform sampler3D u_lut;
uniform vec2 u_rot,u_sz;
uniform vec3 u_A,u_dmin,u_dsc,u_hsl[8];
uniform float u_flip,u_ex,u_con,u_hi,u_sh,u_wh,u_bl,u_tmp,u_tnt,u_vib,u_sat,u_cla,u_shp,u_vig,u_grn,u_fad,u_dh,u_dg,u_hslOn,u_lutI,u_lutN;
const vec3 LW=vec3(.2126,.7152,.0722);
const float C[8]=float[8](0.,.0833,.1667,.3333,.5,.6667,.75,.8333);
float lum(vec3 c){return dot(c,LW);}
// pow an toan: tranh NaN/undefined khi kenh = 0 tren GPU di dong
vec3 safePow(vec3 v,vec3 e){return pow(max(v,vec3(1e-7)),e)*step(vec3(1e-7),v);}
vec3 toHsl(vec3 c){
  float mx=max(c.r,max(c.g,c.b)),mn=min(c.r,min(c.g,c.b)),l=(mx+mn)*.5,d=mx-mn,h=0.,s=0.;
  if(d>1e-4){s=min(1.,d/(1.-abs(2.*l-1.)+1e-4));
    h=mx==c.r?mod((c.g-c.b)/d,6.):mx==c.g?(c.b-c.r)/d+2.:(c.r-c.g)/d+4.;
    h=fract(h/6.);}
  return vec3(h,s,l);}
vec3 fromHsl(vec3 c){
  float a=c.y*min(c.z,1.-c.z);vec3 k=mod(vec3(0.,8.,4.)+c.x*12.,12.);
  return c.z-a*max(vec3(-1.),min(min(k-3.,9.-k),vec3(1.)));}
void main(){
  // hinh hoc: lat ngang + xoay 0/90/180/270 (toa do y huong xuong)
  vec2 d=q-.5;if(u_flip>.5)d.x=-d.x;
  vec2 s=vec2(u_rot.x*d.x+u_rot.y*d.y,-u_rot.y*d.x+u_rot.x*d.y)+.5;
  vec2 px=fwidth(s);
  vec3 c=texture(u_img,s).rgb;
  float L0=lum(c),dt=0.;
  // chi tiet: cong sai khac do sang, giu nguyen mau
  if(u_shp>0.){
    vec3 n=texture(u_img,s+vec2(px.x,0.)).rgb+texture(u_img,s-vec2(px.x,0.)).rgb+texture(u_img,s+vec2(0.,px.y)).rgb+texture(u_img,s-vec2(0.,px.y)).rgb;
    dt+=(L0-lum(n*.25))*u_shp*1.8;}
  if(u_cla!=0.){
    float lb=max(log2(max(u_sz.x,u_sz.y)/110.),0.),m=1.-(2.*L0-1.)*(2.*L0-1.);
    dt+=(L0-lum(textureLod(u_img,s,lb).rgb))*u_cla*m*1.4;}
  // dehaze: J=(I-A)/max(t,t0)+A, t=1-w*dark(I/A); gamma u_dg (tinh tren CPU) giu do sang trung binh nen anh khong toi den
  if(u_dh>0.){
    float dk=min(1.,min(c.r/u_A.r,min(c.g/u_A.g,c.b/u_A.b)));
    float t=max(1.-.6*u_dh*dk,.35);
    c=safePow(clamp((c-u_A)/t+u_A,0.,1.),vec3(u_dg));
  }else if(u_dh<0.){float t=1.+.6*u_dh;c=c*t+u_A*(1.-t);}
  c+=dt;
  // anh sang tuyen tinh: can bang trang + phoi sang
  c=safePow(c,vec3(2.2));
  vec3 wb=vec3(1.+.25*u_tmp+.1*u_tnt,1.-.2*u_tnt,1.-.25*u_tmp+.1*u_tnt);wb/=lum(wb);
  c*=wb*exp2(u_ex*2.);
  // cuu vung sang trong khong gian tuyen tinh (xu ly duoc ca gia tri > 1 do phoi sang): giu nguyen duoi 0.35
  float linL=lum(c);
  if(u_hi<0.){
    float k=-u_hi*1.6,over=max(linL-.35,0.);
    float tgt=min(linL,.35)+over/(1.+k*over*1.8);
    c*=tgt/max(linL,1e-5);
  }else if(u_hi>0.){c*=1.+u_hi*.6*smoothstep(.2,.9,linL);}
  // nen mem chong chay gat khi tang phoi sang
  if(u_ex>0.){
    float knee=1.-.2*u_ex,r=1.-knee;
    vec3 ov=max(c-knee,0.);
    c=min(c,vec3(knee))+(r*ov)/(r+ov);
  }
  c=safePow(c,vec3(1./2.2));
  // vung toi / trang / den: nhan theo mat na, khong chen vao den tuyet doi
  float l=lum(c);
  c*=1.+u_sh*mix(.7,1.2,step(0.,u_sh))*smoothstep(0.,.12,l)*(1.-smoothstep(.15,.65,l));
  c*=1.+u_wh*.3*smoothstep(.7,1.1,l);
  float bp=-u_bl*.12;c=(c-bp)/(1.-bp);
  c=clamp(c,0.,1.);
  c=u_con>0.?mix(c,c*c*(3.-2.*c),u_con*.85):.5+(c-.5)*(1.+.6*u_con);
  c=c*(1.-.22*u_fad)+.22*u_fad;
  // mau: vibrance (tranh da nguoi) + saturation
  if(u_vib!=0.){
    float mx=max(c.r,max(c.g,c.b)),sa=(mx-min(c.r,min(c.g,c.b)))/(mx+1e-4);
    float sk=.5+.5*smoothstep(0.,.1,abs(toHsl(clamp(c,0.,1.)).x-.07));
    c=mix(vec3(lum(c)),c,1.+u_vib*(1.-sa)*sk);}
  c=clamp(mix(vec3(lum(c)),c,1.+u_sat),0.,1.);
  // HSL 8 dai: noi suy tuyen tinh giua cac tam dai; bao ve hai dau den/trang
  if(u_hslOn>.5){
    vec3 h=toHsl(c),P=vec3(0.);
    for(int i=0;i<8;i++){float a=C[i],b=i<7?C[i+1]:1.;if(h.x>=a&&h.x<b)P=mix(u_hsl[i],u_hsl[(i+1)%8],(h.x-a)/(b-a));}
    float k=smoothstep(.04,.25,h.y)*smoothstep(.02,.12,h.z);
    float lRoll=4.*h.z*(1.-h.z);
    h.x=fract(h.x+P.x*.08*k);h.y=clamp(h.y*(1.+P.y*k),0.,1.);h.z=clamp(h.z+P.z*.25*k*lRoll,0.,1.);
    c=fromHsl(h);}
  // 3D LUT (bu nua texel de noi suy chinh xac o mep)
  if(u_lutI>0.){
    vec3 lc=clamp((c-u_dmin)*u_dsc,0.,1.)*((u_lutN-1.)/u_lutN)+.5/u_lutN;
    c=mix(c,texture(u_lut,lc).rgb,u_lutI);}
  // vignette theo khung hinh + hat phim
  float v=smoothstep(.45,1.35,length(d*2.));
  c=u_vig<0.?c*(1.+u_vig*v*.85):mix(c,vec3(1.),u_vig*v*.6);
  if(u_grn>0.){
    float n=fract(sin(dot(gl_FragCoord.xy,vec2(12.9898,78.233)))*43758.5453)-.5;
    c+=n*u_grn*.22*(1.-abs(lum(c)*2.-1.)*.7);}
  o=vec4(clamp(c,0.,1.),1.);
}`;

const NAMES='u_img u_lut u_rot u_sz u_A u_dmin u_dsc u_hsl u_flip u_ex u_con u_hi u_sh u_wh u_bl u_tmp u_tnt u_vib u_sat u_cla u_shp u_vig u_grn u_fad u_dh u_dg u_hslOn u_lutI u_lutN'.split(' ');
// uniform ← khóa adj (chia 100)
const MAP={u_ex:'exposure',u_con:'contrast',u_hi:'highlights',u_sh:'shadows',u_wh:'whites',u_bl:'blacks',u_tmp:'temp',u_tnt:'tint',
  u_vib:'vibrance',u_sat:'saturation',u_cla:'clarity',u_shp:'sharpness',u_vig:'vignette',u_grn:'grain',u_fad:'fade',u_dh:'dehaze'};

export function createEngine(canvas,{maxSize=2048,preserveDrawingBuffer=false,loseContextOnDestroy=false,keepSource=true,onContextRestored=null}={}){
  const gl=canvas.getContext('webgl2',{antialias:false,preserveDrawingBuffer,powerPreference:'high-performance'});
  if(!gl)throw new Error('WebGL2 không khả dụng');
  const HS=128,hPx=new Uint8Array(HS*HS*4),U={};
  let pg,vbo,dummy,hTex,hFbo;
  let tex=null,lutTex=null,lut=null,lutRec=null,last=null,W=1,H=1,A=[1,1,1],thumb=null,vp=[0,0,1,1],dgKey=null,dgVal=1,srcKeep=null;
  const cv2=(w,h)=>{const c=document.createElement('canvas');c.width=w;c.height=h;return c};
  const free=c=>{if(c)c.width=c.height=0};   // trả backing store của canvas 2D tạm

  const shader=(t,s)=>{const o=gl.createShader(t);gl.shaderSource(o,s);gl.compileShader(o);
    if(!gl.getShaderParameter(o,gl.COMPILE_STATUS))throw new Error(gl.getShaderInfoLog(o));return o};
  // RGB16F lọc tuyến tính được trong WebGL2 lõi (RGB32F thì không chắc) → không cần extension
  const tex3=(n,data,ch)=>{const t=gl.createTexture();gl.bindTexture(gl.TEXTURE_3D,t);
    gl.texImage3D(gl.TEXTURE_3D,0,ch===4?gl.RGBA16F:gl.RGB16F,n,n,n,0,ch===4?gl.RGBA:gl.RGB,gl.FLOAT,data);
    gl.texParameteri(gl.TEXTURE_3D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_3D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    for(const w of[gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T,gl.TEXTURE_WRAP_R])gl.texParameteri(gl.TEXTURE_3D,w,gl.CLAMP_TO_EDGE);
    return t};

  // Toàn bộ tài nguyên GL tạo ở đây để gọi lại được khi context được khôi phục
  function initGL(){
    const vs=shader(gl.VERTEX_SHADER,VS),fs=shader(gl.FRAGMENT_SHADER,FS);
    pg=gl.createProgram();gl.attachShader(pg,vs);gl.attachShader(pg,fs);gl.linkProgram(pg);
    if(!gl.getProgramParameter(pg,gl.LINK_STATUS))throw new Error(gl.getProgramInfoLog(pg));
    gl.detachShader(pg,vs);gl.detachShader(pg,fs);gl.deleteShader(vs);gl.deleteShader(fs);
    gl.useProgram(pg);
    for(const n of NAMES)U[n]=gl.getUniformLocation(pg,n);
    vbo=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,vbo);
    gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,1,1]),gl.STATIC_DRAW);
    const loc=gl.getAttribLocation(pg,'p');gl.enableVertexAttribArray(loc);gl.vertexAttribPointer(loc,2,gl.FLOAT,false,0,0);
    gl.uniform1i(U.u_img,0);gl.uniform1i(U.u_lut,1);
    dummy=tex3(1,new Float32Array(3),3);lutTex=dummy;   // luôn có texture 3D hợp lệ ở unit 1
    // FBO 128×128 dùng lại cho biểu đồ màu (không đọc cả khung hình DPR cao)
    hTex=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,hTex);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,HS,HS,0,gl.RGBA,gl.UNSIGNED_BYTE,null);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    hFbo=gl.createFramebuffer();gl.bindFramebuffer(gl.FRAMEBUFFER,hFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,hTex,0);
    gl.bindFramebuffer(gl.FRAMEBUFFER,null);
  }

  // Mất context (khóa màn hình, chuyển app, thiếu RAM): chặn mặc định để trình duyệt được phép khôi phục,
  // rồi dựng lại chương trình, LUT, texture nguồn (từ bản sao giữ lại) và vẽ lại khung cuối.
  const onLost=e=>e.preventDefault();
  const onRestored=()=>{
    tex=null;lutTex=null;hTex=hFbo=null;
    initGL();buildLut();
    if(srcKeep)uploadTex(srcKeep);
    if(last)draw(last);
    onContextRestored?.();
  };
  canvas.addEventListener('webglcontextlost',onLost,false);
  canvas.addEventListener('webglcontextrestored',onRestored,false);
  initGL();

  // Gamma bù sáng cho dehaze: pow(J,g) có độ sáng trung bình = ảnh gốc, giữ nguyên điểm đen/trắng (công thức khớp shader)
  const dgamma=d=>{
    if(d<=0||!thumb)return 1;
    let mi=0,mj=0;
    for(let i=0;i<1024;i++){
      const c=[thumb[i*3],thumb[i*3+1],thumb[i*3+2]];
      const dk=Math.min(1,c[0]/A[0],c[1]/A[1],c[2]/A[2]);
      const t=Math.max(1-.6*d*dk,.35);
      const J=c.map((x,k)=>Math.min(1,Math.max(0,(x-A[k])/t+A[k])));
      mi+=.2126*c[0]+.7152*c[1]+.0722*c[2];
      mj+=.2126*J[0]+.7152*J[1]+.0722*J[2];
    }
    mi/=1024;mj/=1024;
    if(mi<=.01||mi>=.99||mj>=mi)return 1;
    return Math.min(1,Math.max(.45,Math.log(mi)/Math.log(Math.max(mj,1e-4))));
  };

  function uploadTex(src){
    if(tex)gl.deleteTexture(tex);
    tex=gl.createTexture();gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,tex);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,src);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
  }

  function setSourceImage(img){
    if(gl.isContextLost())return;
    let w=img.naturalWidth||img.width,h=img.naturalHeight||img.height;
    const maxGpu=Math.min(maxSize,gl.getParameter(gl.MAX_TEXTURE_SIZE),gl.getParameter(gl.MAX_RENDERBUFFER_SIZE));
    const k=Math.min(1,maxGpu/Math.max(w,h));
    let src=img,own=null;                       // own: canvas do engine tạo, cần giải phóng/giữ lại
    if(k<1||keepSource){
      w=Math.round(w*k);h=Math.round(h*k);own=src=cv2(w,h);
      const x=own.getContext('2d');x.imageSmoothingQuality='high';x.drawImage(img,0,0,w,h);
    }
    uploadTex(src);
    // Mẫu 32×32: ánh sáng khí quyển A (trung bình 1% điểm có kênh tối sáng nhất) + điểm mẫu để cân độ sáng
    const tc=cv2(32,32),t=tc.getContext('2d',{willReadFrequently:true});
    t.drawImage(src,0,0,32,32);
    const p=t.getImageData(0,0,32,32).data,dk=[];
    free(tc);
    thumb=new Float32Array(3072);
    for(let i=0;i<1024;i++){for(let c=0;c<3;c++)thumb[i*3+c]=p[i*4+c]/255;dk.push([Math.min(thumb[i*3],thumb[i*3+1],thumb[i*3+2]),i])}
    dk.sort((a,b)=>b[0]-a[0]);A=[0,0,0];
    for(let j=0;j<10;j++)for(let c=0;c<3;c++)A[c]+=thumb[dk[j][1]*3+c]/10;
    A=A.map(x=>Math.min(1,Math.max(.35,x)));
    if(keepSource){free(srcKeep);srcKeep=own}else free(own);   // ảnh cũ được trả lại, không tích tụ
    dgKey=null;W=w;H=h;if(last)draw(last);
  }

  // rec: {size, data:Float32Array RGB(A) R chạy nhanh nhất, domainMin, domainMax}; null = gỡ LUT
  function buildLut(){
    if(lutTex&&lutTex!==dummy)gl.deleteTexture(lutTex);
    lutTex=dummy;lut=null;
    if(lutRec&&lutRec.data){const n=lutRec.size;lutTex=tex3(n,lutRec.data,lutRec.data.length/(n*n*n));
      lut={n,min:lutRec.domainMin||[0,0,0],max:lutRec.domainMax||[1,1,1]}}
  }
  function setLut(rec){lutRec=rec||null;buildLut();if(last)draw(last)}

  function draw(a){
    last=a;if(!tex||gl.isContextLost())return;
    const cw=gl.drawingBufferWidth,ch=gl.drawingBufferHeight;if(!cw||!ch)return;   // kích thước thật của bộ đệm vẽ
    const v=(k,d=0)=>a[k]??d;
    const rot=((v('rotation')%360)+360)%360,ar=rot%180?H/W:W/H,vw=Math.min(cw,ch*ar),vh=vw/ar;
    vp=[Math.round((cw-vw)/2),Math.round((ch-vh)/2),Math.max(1,Math.round(vw)),Math.max(1,Math.round(vh))];
    gl.viewport(0,0,cw,ch);gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT);gl.viewport(...vp);
    const r=rot*Math.PI/180;
    gl.uniform2f(U.u_rot,Math.round(Math.cos(r)),Math.round(Math.sin(r)));
    gl.uniform2f(U.u_sz,W,H);gl.uniform1f(U.u_flip,v('flipH')?1:0);
    for(const u in MAP)gl.uniform1f(U[u],v(MAP[u])/100);
    const dh=v('dehaze')/100;if(dh!==dgKey){dgKey=dh;dgVal=dgamma(dh)}
    gl.uniform1f(U.u_dg,dgVal);gl.uniform3fv(U.u_A,A);
    const hs=a.hsl,on=!!hs&&hs.some(x=>x);gl.uniform1f(U.u_hslOn,on?1:0);
    if(on)gl.uniform3fv(U.u_hsl,Float32Array.from({length:24},(_,i)=>(hs[i]||0)/100));
    const li=lut&&a.lutId?v('lutIntensity',100)/100:0;gl.uniform1f(U.u_lutI,li);
    if(li>0){gl.uniform1f(U.u_lutN,lut.n);gl.uniform3fv(U.u_dmin,lut.min);
      gl.uniform3fv(U.u_dsc,lut.max.map((m,i)=>1/((m-lut.min[i])||1)))}
    gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,tex);
    gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_3D,lutTex);
    gl.drawArrays(gl.TRIANGLE_STRIP,0,4);
  }

  // w,h = kích thước CSS của khung chứa; canvas nhận ×DPR (tối đa 2) để nhẹ trên di động
  function resizeViewport(w,h){
    const d=Math.min(window.devicePixelRatio||1,2);
    canvas.width=Math.max(1,Math.round(w*d));canvas.height=Math.max(1,Math.round(h*d));
    if(last)draw(last);
  }

  // Vẽ lại cùng uniform của khung gần nhất vào FBO 128×128 rồi đọc — nhẹ, không đụng canvas hiển thị
  function getHistogramData(){
    if(!tex||!last||gl.isContextLost())return null;
    gl.bindFramebuffer(gl.FRAMEBUFFER,hFbo);gl.viewport(0,0,HS,HS);
    gl.uniform1f(U.u_shp,0);                    // sharpen phụ thuộc pixel màn hình → bỏ ở lưới 128×128 (draw() sau sẽ đặt lại)
    gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,tex);
    gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_3D,lutTex);
    gl.drawArrays(gl.TRIANGLE_STRIP,0,4);
    gl.readPixels(0,0,HS,HS,gl.RGBA,gl.UNSIGNED_BYTE,hPx);
    gl.bindFramebuffer(gl.FRAMEBUFFER,null);
    const R=new Uint32Array(256),G=new Uint32Array(256),B=new Uint32Array(256),L=new Uint32Array(256);
    for(let i=0;i<hPx.length;i+=4){const r=hPx[i],g=hPx[i+1],b=hPx[i+2];R[r]++;G[g]++;B[b]++;L[Math.round(.2126*r+.7152*g+.0722*b)]++}
    return{luma:L,r:R,g:G,b:B};
  }

  function destroy(){
    canvas.removeEventListener('webglcontextlost',onLost);canvas.removeEventListener('webglcontextrestored',onRestored);
    if(!gl.isContextLost()){
      if(tex)gl.deleteTexture(tex);
      if(lutTex&&lutTex!==dummy)gl.deleteTexture(lutTex);
      gl.deleteTexture(dummy);gl.deleteTexture(hTex);gl.deleteFramebuffer(hFbo);gl.deleteBuffer(vbo);gl.deleteProgram(pg);
      if(loseContextOnDestroy)gl.getExtension('WEBGL_lose_context')?.loseContext();   // khóa canvas: chỉ dùng cho canvas ẩn 1 lần
    }
    free(srcKeep);srcKeep=null;tex=lutTex=lut=lutRec=last=thumb=null;
  }

  return{setSourceImage,setLut,renderFrame:draw,resizeViewport,getHistogramData,destroy};
}

// Hàm export theo hợp đồng (engine mặc định dùng cho app.js)
let cur=null;
export const initEngine=(canvas,opts)=>{cur?.destroy();return(cur=createEngine(canvas,opts))};   // dọn bản cũ để không rò rỉ context
export const setSourceImage=i=>cur?.setSourceImage(i);
export const setLut=r=>cur?.setLut(r);
export const renderFrame=a=>cur?.renderFrame(a);
export const resizeViewport=(w,h)=>cur?.resizeViewport(w,h);
export const getHistogramData=()=>cur?.getHistogramData();
export const destroyEngine=()=>{cur?.destroy();cur=null};
