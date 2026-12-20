"use strict";

// Front page art.
//  - WebGPU browsers  -> the full-bleed fractal-flame hero (/flame/hero.js, an
//    ES module; this file stays ES5 because assets/*.js is minified by classic
//    uglifyjs, which can't parse the module's dynamic import()).
//  - Low-power / non-WebGPU devices (phones, Firefox, Safari<18) -> the original
//    composition below (drifting lines + circles + a small WebGL fractal disc),
//    UNCHANGED. hero.js also calls window.__flameFallback() if it has no usable
//    GPU or the engine bails, so those devices land here too.
(function () {
    function createLines(fragment) {
        var container = document.createElement("div")
        container.className = "space-container"
        var space = document.createElement("div")
        space.className = "space"
        container.appendChild(space)
        fragment.appendChild(container)
        var line = document.createElement("div")
        line.className = "line"
        for (var i = 0; i < 40; i++) {
            var el = line.cloneNode(true)
            el.style.top = 2 * i + 0.4 * Math.random() + 'vh'
            space.appendChild(el)
        }
    }

    function createCircles(fragment) {
        var circle = document.createElement("div")
        circle.className = "circle"
        fragment.appendChild(circle.cloneNode(true))
        circle.className = "circle dark"
        fragment.appendChild(circle.cloneNode(true))
    }

    function createFractal(fragment) {
        var size = 64
        var canvas = document.createElement("canvas")
        canvas.width = canvas.height = size
        canvas.className = "circle fractal"
        fragment.appendChild(canvas)

        var gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl")
        if (gl == null) return

        var vertexShader = gl.createShader(gl.VERTEX_SHADER)
        gl.shaderSource(vertexShader, "attribute vec2 position;\nvoid main(){gl_Position=vec4(position,0,1);}")
        gl.compileShader(vertexShader)
        if (!gl.getShaderParameter(vertexShader, gl.COMPILE_STATUS)) return

        var fragmentShader = gl.createShader(gl.FRAGMENT_SHADER)
        gl.shaderSource(fragmentShader, "#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\n#else\nprecision mediump float;\n#endif\nuniform float time;uniform vec2 resolution;vec3 e(float f){return vec3(.02,.5,.4)+vec3(.8,.3,.1)*cos(6.28319*(vec3(1.,2.,4.)*f+vec3(.8,.4,.65)));}void main(void){vec2 g=((gl_FragCoord.xy-resolution*.5)/min(resolution.x,resolution.y))*20.;float h=.0;float i=(7.295+.0001*time)*6.28319;float j=cos(i);float k=sin(i);vec2 l=vec2(j,-k);vec2 m=vec2(k,j);vec2 n=vec2(0,1.618);float o=3.521+.0001*time;for(int p=0;p<800;p++){float q=dot(g,g);if(q>1.){q=1./q;g*=q;}h*=.99;h+=q;g=vec2(dot(g,l),dot(g,m))*o+n;}gl_FragColor=vec4(e(fract(.01*time+h)),1.);}")
        gl.compileShader(fragmentShader)
        if (!gl.getShaderParameter(fragmentShader, gl.COMPILE_STATUS)) return

        var shader = gl.createProgram()
        gl.attachShader(shader, vertexShader)
        gl.attachShader(shader, fragmentShader)
        gl.linkProgram(shader)
        if (!gl.getProgramParameter(shader, gl.LINK_STATUS)) return
        gl.useProgram(shader)

        var positionAttrib = gl.getAttribLocation(shader, "position")
        if (positionAttrib < 0) return
        gl.enableVertexAttribArray(positionAttrib)
        var timeUniform = gl.getUniformLocation(shader, "time")
        gl.uniform1f(timeUniform, 0)
        var resolutionUniform = gl.getUniformLocation(shader, "resolution")
        gl.uniform2f(resolutionUniform, size, size)

        var vertexPosBuffer = gl.createBuffer()
        gl.bindBuffer(gl.ARRAY_BUFFER, vertexPosBuffer)
        var vertices = [-1, -1, 1, -1, -1, 1, 1, 1]
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.STATIC_DRAW)
        gl.vertexAttribPointer(positionAttrib, 2, gl.FLOAT, false, 0, 0)

        var rand = Math.random()
        var timeOffset = 3900
        var reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches
        var rafId = 0
        var contextLost = false

        function drawFrame(time) {
            var ts = time / 1000
            gl.uniform1f(timeUniform, ts + timeOffset + 300 * rand)
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        }

        function render(time) {
            rafId = 0
            if (contextLost || document.hidden) return
            drawFrame(time)
            if (!reducedMotion) {
                rafId = requestAnimationFrame(render)
            }
        }

        canvas.addEventListener("webglcontextlost", function (e) {
            e.preventDefault()
            contextLost = true
            if (rafId) {
                cancelAnimationFrame(rafId)
                rafId = 0
            }
        })

        document.addEventListener("visibilitychange", function () {
            if (!document.hidden && !contextLost && !reducedMotion && !rafId) {
                rafId = requestAnimationFrame(render)
            }
        })

        if (reducedMotion) {
            drawFrame(0)
        } else if (!document.hidden) {
            rafId = requestAnimationFrame(render)
        }
    }

    var spaceCreated = false
    function createSpace() {
        if (spaceCreated) return
        spaceCreated = true
        var fragment = document.createDocumentFragment()
        createLines(fragment)
        createCircles(fragment)
        createFractal(fragment)
        document.body.appendChild(fragment)
    }

    if (navigator.gpu) {
        // try the WebGPU flame; hero.js falls back to the original composition
        // (via __flameFallback) if there's no usable GPU or the engine errors.
        window.__flameFallback = createSpace
        var s = document.createElement("script")
        s.type = "module"
        s.src = "/flame/hero.js"
        s.onerror = createSpace
        document.head.appendChild(s)
    } else {
        createSpace()
    }
})();
