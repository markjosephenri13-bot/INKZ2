import React from 'react'
import { fabric } from 'fabric'
import {
  CheckCircle2,
  ImagePlus,
  ImageUp,
  RotateCcw,
  RotateCw,
  ScanSearch,
  Trash2,
  UploadCloud,
} from 'lucide-react'

const CANVAS_WIDTH = 920
const CANVAS_HEIGHT = 560
const clamp = (value, min, max) => Math.max(min, Math.min(max, value))
const TATTOO_OVERLAY_WIDTH = 220
const PIXELS_PER_INCH = 55

const WARP_STRENGTH = 0.035
const HANDLE_IDLE_MS = 1500
const DEFAULT_THRESHOLD = 150
const INK_COLOR = { r: 15, g: 12, b: 10 }

const clampPlacementToCanvas = (placement) => ({
  ...placement,
  x: Math.max(0, Math.min(CANVAS_WIDTH, placement.x)),
  y: Math.max(0, Math.min(CANVAS_HEIGHT, placement.y)),
  width: Math.max(1, Math.min(CANVAS_WIDTH, placement.width)),
  height: Math.max(1, Math.min(CANVAS_HEIGHT, placement.height)),
})

const getBodyPlacementFromObject = (object) => {
  object.setCoords()

  const coords = object.aCoords
  if (!coords?.tl || !coords?.tr || !coords?.bl) {
    const fallbackBounds = object.getBoundingRect(true, true)
    return clampPlacementToCanvas({
      x: fallbackBounds.left,
      y: fallbackBounds.top,
      width: fallbackBounds.width,
      height: fallbackBounds.height,
    })
  }

  const topWidth = Math.hypot(coords.tr.x - coords.tl.x, coords.tr.y - coords.tl.y)
  const leftHeight = Math.hypot(coords.bl.x - coords.tl.x, coords.bl.y - coords.tl.y)

  return clampPlacementToCanvas({
    x: coords.tl.x,
    y: coords.tl.y,
    width: topWidth,
    height: leftHeight,
    quad: {
      tl: { x: coords.tl.x, y: coords.tl.y },
      tr: { x: coords.tr.x, y: coords.tr.y },
      bl: { x: coords.bl.x, y: coords.bl.y },
      br: { x: coords.br.x, y: coords.br.y },
    },
  })
}

const getSelectableTattooOverlay = (fabricCanvas) => {
  if (!fabricCanvas) return null

  const activeObject = fabricCanvas.getActiveObject()
  if (activeObject?.type === 'image' && activeObject?.data?.originalSrc) {
    return activeObject
  }

  const overlays = fabricCanvas
    .getObjects()
    .filter((object) => object?.type === 'image' && object?.data?.originalSrc)

  return overlays.at(-1) || null
}

const getPrepLayer = (fabricCanvas) => (
  fabricCanvas?.getObjects().find((object) => object?.data?.isPrepLayer) || null
)

const getLuminance = (r, g, b) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255

const rgbToHsl = (r, g, b) => {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const delta = max - min
  const lightness = (max + min) / 2

  if (delta === 0) {
    return { hue: 0, saturation: 0, lightness: lightness * 100 }
  }

  const saturation =
    lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min)

  let hue
  switch (max) {
    case rn:
      hue = (gn - bn) / delta + (gn < bn ? 6 : 0)
      break
    case gn:
      hue = (bn - rn) / delta + 2
      break
    default:
      hue = (rn - gn) / delta + 4
      break
  }

  return {
    hue: hue * 60,
    saturation: saturation * 100,
    lightness: lightness * 100,
  }
}

const sampleChannel = (data, width, height, x, y, channel) => {
  const sx = clamp(Math.round(x), 0, width - 1)
  const sy = clamp(Math.round(y), 0, height - 1)
  return data[(sy * width + sx) * 4 + channel]
}

const sampleLuminance = (data, width, height, x, y) => (
  getLuminance(
    sampleChannel(data, width, height, x, y, 0),
    sampleChannel(data, width, height, x, y, 1),
    sampleChannel(data, width, height, x, y, 2)
  )
)

const sampleAverageLuminance = (data, width, height, x, y, radius = 1) => {
  let total = 0
  let count = 0

  for (let oy = -radius; oy <= radius; oy += 1) {
    for (let ox = -radius; ox <= radius; ox += 1) {
      total += sampleLuminance(data, width, height, x + ox, y + oy)
      count += 1
    }
  }

  return count ? total / count : 0
}

const sampleTattooPixelBilinear = (data, width, height, x, y) => {
  const x0 = clamp(Math.floor(x), 0, width - 1)
  const y0 = clamp(Math.floor(y), 0, height - 1)
  const x1 = clamp(x0 + 1, 0, width - 1)
  const y1 = clamp(y0 + 1, 0, height - 1)
  const tx = clamp(x - x0, 0, 1)
  const ty = clamp(y - y0, 0, 1)

  const sample = (sx, sy, channel) => data[(sy * width + sx) * 4 + channel]
  const interpolate = (channel) => {
    const top = sample(x0, y0, channel) * (1 - tx) + sample(x1, y0, channel) * tx
    const bottom = sample(x0, y1, channel) * (1 - tx) + sample(x1, y1, channel) * tx
    return top * (1 - ty) + bottom * ty
  }

  return {
    r: interpolate(0),
    g: interpolate(1),
    b: interpolate(2),
    a: interpolate(3),
  }
}

const sampleTattooPixelNearest = (data, width, height, x, y) => {
  const sx = clamp(Math.round(x), 0, width - 1)
  const sy = clamp(Math.round(y), 0, height - 1)
  const index = (sy * width + sx) * 4
  return {
    r: data[index],
    g: data[index + 1],
    b: data[index + 2],
    a: data[index + 3],
  }
}

const sampleTattooPixelAdaptive = (data, width, height, x, y, samplingMode) => {
  const nearestSample = sampleTattooPixelNearest(data, width, height, x, y)
  if (samplingMode === 'crisp' || nearestSample.a > 180) {
    return nearestSample
  }
  return sampleTattooPixelBilinear(data, width, height, x, y)
}

const extractTattooInk = (imageData, threshold = DEFAULT_THRESHOLD) => {
  const d = imageData.data
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i]
    const g = d[i + 1]
    const b = d[i + 2]
    const a = d[i + 3]

    if (a < 10) continue

    const luminance = 0.299 * r + 0.587 * g + 0.114 * b
    const whiteness = (r + g + b) / 3
    const saturation = Math.max(r, g, b) - Math.min(r, g, b)

    if (whiteness > 242 && saturation < 18) {
      d[i + 3] = 0
      continue
    }

    const softness = 42
    const rampStart = threshold - softness
    const rampEnd = threshold + softness
    const normalizedInk = clamp((rampEnd - luminance) / Math.max(1, rampEnd - rampStart), 0, 1)
    const sourceAlphaWeight = a / 255
    const alpha = clamp(Math.round(255 * Math.pow(normalizedInk * sourceAlphaWeight, 0.82)), 0, 255)

    if (alpha > 0) {
      d[i] = INK_COLOR.r
      d[i + 1] = INK_COLOR.g
      d[i + 2] = INK_COLOR.b
      d[i + 3] = alpha
    } else {
      d[i + 3] = 0
    }
  }
  return imageData
}

const softEdgePass = (imageData, width, height) => {
  const d = imageData.data
  const output = new Uint8ClampedArray(d)

  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const idx = (y * width + x) * 4
      const alpha = d[idx + 3]
      if (alpha !== 255) continue

      const neighbors = [
        d[((y - 1) * width + x) * 4 + 3],
        d[((y + 1) * width + x) * 4 + 3],
        d[(y * width + (x - 1)) * 4 + 3],
        d[(y * width + (x + 1)) * 4 + 3],
      ]
      const transparentNeighbors = neighbors.filter((neighborAlpha) => neighborAlpha === 0).length

      if (transparentNeighbors >= 2) {
        output[idx] = INK_COLOR.r
        output[idx + 1] = INK_COLOR.g
        output[idx + 2] = INK_COLOR.b
        output[idx + 3] = 178
      }
    }
  }

  return new ImageData(output, width, height)
}

const normalizeWarpedTattoo = (imageData, threshold = DEFAULT_THRESHOLD) => {
  const d = imageData.data

  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3]
    if (a < 8) {
      d[i + 3] = 0
      continue
    }

    const r = d[i]
    const g = d[i + 1]
    const b = d[i + 2]
    const brightness = (r * 299 + g * 587 + b * 114) / 1000
    const saturation = Math.max(r, g, b) - Math.min(r, g, b)

    if (brightness > 236 && saturation < 20) {
      d[i + 3] = 0
      continue
    }

    const lower = Math.max(0, threshold - 36)
    const upper = threshold + 54
    const normalized = clamp((upper - brightness) / Math.max(1, upper - lower), 0, 1)
    const preservedAlpha = clamp(Math.round(a * (0.35 + normalized * 0.9)), 0, 255)

    if (normalized <= 0.02) {
      d[i + 3] = 0
      continue
    }

    d[i] = INK_COLOR.r
    d[i + 1] = INK_COLOR.g
    d[i + 2] = INK_COLOR.b
    d[i + 3] = Math.max(96, preservedAlpha)
  }

  return imageData
}
const renderBodyPhotoToCanvas = (backgroundImage) => {
  const canvas = document.createElement('canvas')
  canvas.width = CANVAS_WIDTH
  canvas.height = CANVAS_HEIGHT
  const ctx = canvas.getContext('2d')
  if (!ctx || !backgroundImage?.getElement?.()) {
    return null
  }

  const element = backgroundImage.getElement()
  const width = (backgroundImage.width || element.naturalWidth || element.width) * (backgroundImage.scaleX || 1)
  const height = (backgroundImage.height || element.naturalHeight || element.height) * (backgroundImage.scaleY || 1)
  const left = backgroundImage.left || 0
  const top = backgroundImage.top || 0
  ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT)
  ctx.drawImage(element, left, top, width, height)
  return {
    canvas,
    ctx,
    imageData: ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT),
  }
}

const sampleAverageSkinLightness = (bodyImageData, centerX, centerY) => {
  const { data, width, height } = bodyImageData
  let total = 0
  let count = 0

  for (let y = -2; y <= 2; y += 1) {
    for (let x = -2; x <= 2; x += 1) {
      const sx = clamp(Math.round(centerX + x), 0, width - 1)
      const sy = clamp(Math.round(centerY + y), 0, height - 1)
      const index = (sy * width + sx) * 4
      const { lightness } = rgbToHsl(data[index], data[index + 1], data[index + 2])
      total += lightness
      count += 1
    }
  }

  return count ? total / count : 60
}

const mapSkinLightnessToOpacity = (lightness) => {
  if (lightness <= 50) return 0.82
  if (lightness <= 70) return 0.87
  return 0.91
}

const isSkinPixel = (r, g, b) => {
  const { hue, saturation, lightness } = rgbToHsl(r, g, b)
  return hue >= 5 && hue <= 30 && saturation > 15 && lightness >= 20 && lightness <= 80
}

const buildSkinMask = (bodyImageData) => {
  const mask = new Uint8Array(bodyImageData.width * bodyImageData.height)
  const { data, width, height } = bodyImageData

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4
      mask[y * width + x] = isSkinPixel(data[index], data[index + 1], data[index + 2]) ? 1 : 0
    }
  }

  return mask
}

const interpolateQuadPoint = (quad, u, v) => {
  if (!quad?.tl || !quad?.tr || !quad?.bl || !quad?.br) {
    return null
  }

  const topX = quad.tl.x + (quad.tr.x - quad.tl.x) * u
  const topY = quad.tl.y + (quad.tr.y - quad.tl.y) * u
  const bottomX = quad.bl.x + (quad.br.x - quad.bl.x) * u
  const bottomY = quad.bl.y + (quad.br.y - quad.bl.y) * u

  return {
    x: topX + (bottomX - topX) * v,
    y: topY + (bottomY - topY) * v,
  }
}

const warpTattooBySkinGradients = ({
  sourceImageData,
  skinImageData,
  skinMask,
  sourceWidth,
  sourceHeight,
  placement,
  warpStrength = WARP_STRENGTH,
  samplingMode = 'crisp',
}) => {
  const output = new ImageData(sourceWidth, sourceHeight)
  const { data: skinData, width: skinWidth, height: skinHeight } = skinImageData

  for (let v = 0; v < sourceHeight; v += 1) {
    const vNorm = sourceHeight > 1 ? v / (sourceHeight - 1) : 0.5
    for (let u = 0; u < sourceWidth; u += 1) {
      const uNorm = sourceWidth > 1 ? u / (sourceWidth - 1) : 0.5
      const mappedPoint =
        interpolateQuadPoint(placement?.quad, uNorm, vNorm) || {
          x: (placement?.x || 0) + uNorm * Math.max(1, (placement?.width || 1) - 1),
          y: (placement?.y || 0) + vNorm * Math.max(1, (placement?.height || 1) - 1),
        }
      const sampleX = mappedPoint.x
      const sampleY = mappedPoint.y
      const gx =
        sampleAverageLuminance(skinData, skinWidth, skinHeight, sampleX + 2, sampleY, 1) -
        sampleAverageLuminance(skinData, skinWidth, skinHeight, sampleX - 2, sampleY, 1)
      const gy =
        sampleAverageLuminance(skinData, skinWidth, skinHeight, sampleX, sampleY + 2, 1) -
        sampleAverageLuminance(skinData, skinWidth, skinHeight, sampleX, sampleY - 2, 1)
      const edgeWeight = Math.abs(uNorm * 2 - 1)
      const curvatureWeight = 0.42 + edgeWeight * 0.58
      const dx = gx * sourceWidth * warpStrength * curvatureWeight * 0.42
      const dy = gy * sourceHeight * warpStrength * 0.28
      const sample = sampleTattooPixelAdaptive(
        sourceImageData.data,
        sourceWidth,
        sourceHeight,
        u + dx,
        v + dy,
        samplingMode
      )
      const bodyX = clamp(Math.round(sampleX), 0, skinWidth - 1)
      const bodyY = clamp(Math.round(sampleY), 0, skinHeight - 1)
      const onSkin = skinMask[bodyY * skinWidth + bodyX] === 1
      const index = (v * sourceWidth + u) * 4
      output.data[index] = sample.r
      output.data[index + 1] = sample.g
      output.data[index + 2] = sample.b
      output.data[index + 3] = onSkin ? sample.a : 0
    }
  }

  return output
}

const getDetectedSizeCategory = (longestSideInches, presets = []) => {
  if (!Number.isFinite(longestSideInches) || longestSideInches <= 0) return null

  const directMatch = presets.find(
    (preset) =>
      typeof preset?.minInches === 'number' &&
      typeof preset?.maxInches === 'number' &&
      longestSideInches >= preset.minInches &&
      longestSideInches <= preset.maxInches
  )

  if (directMatch) return directMatch

  return presets.reduce((closest, preset) => {
    if (!preset || typeof preset.targetInches !== 'number') return closest
    if (!closest) return preset
    const presetDistance = Math.abs(longestSideInches - preset.targetInches)
    const closestDistance = Math.abs(longestSideInches - closest.targetInches)
    return presetDistance < closestDistance ? preset : closest
  }, null)
}

const buildOverlayMetrics = (object, presets = [], baseRatePerSquareInch = 12) => {
  if (!object?.getScaledWidth || !object?.getScaledHeight) return null

  const widthPx = Math.max(1, object.getScaledWidth())
  const heightPx = Math.max(1, object.getScaledHeight())
  const widthInches = widthPx / PIXELS_PER_INCH
  const heightInches = heightPx / PIXELS_PER_INCH
  const areaSquareInches = widthInches * heightInches
  const detectedPreset = getDetectedSizeCategory(
    Math.max(widthInches, heightInches),
    presets
  )

  return {
    widthPx,
    heightPx,
    widthInches,
    heightInches,
    areaSquareInches,
    estimatedPrice: areaSquareInches * baseRatePerSquareInch,
    detectedSizeId: detectedPreset?.id || null,
    detectedSizeLabel: detectedPreset?.label || 'Custom',
  }
}

function ensureOpenCvScript() {
  if (typeof window === 'undefined') {
    return Promise.resolve()
  }

  if (window.cv) {
    return Promise.resolve(window.cv)
  }

  const existingScript = document.querySelector('script[data-opencv-preview="true"]')
  if (existingScript) {
    return new Promise((resolve, reject) => {
      existingScript.addEventListener('load', () => resolve(window.cv), { once: true })
      existingScript.addEventListener('error', () => reject(new Error('Failed to load OpenCV.js.')), {
        once: true,
      })
    })
  }

  return new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = 'https://docs.opencv.org/4.10.0/opencv.js'
    script.async = true
    script.type = 'text/javascript'
    script.dataset.opencvPreview = 'true'
    script.onload = () => resolve(window.cv)
    script.onerror = () => reject(new Error('Failed to load OpenCV.js.'))
    document.head.appendChild(script)
  })
}

export default function TattooPreviewStudio({
  embedded = false,
  onConfirm,
  confirmLabel = 'Confirm',
  onExportChange,
  sizePresets = [],
  selectedSizePresetId = '',
  sizeSelectionSource = 'manual',
  onSizePresetAutoChange,
  onMetricsChange,
  baseRatePerSquareInch = 12,
}) {
  const canvasRef = React.useRef(null)
  const fabricCanvasRef = React.useRef(null)
  const livePreviewTimeoutRef = React.useRef(null)
  const livePreviewTokenRef = React.useRef(0)
  const selectionHideTimeoutRef = React.useRef(null)
  const syncOverlayMetricsRef = React.useRef(null)
  const enforceOverlaySizeRulesRef = React.useRef(null)
  const updatePrepLayerRef = React.useRef(null)
  const setOverlayHandleVisibilityRef = React.useRef(null)
  const interactionFrameRef = React.useRef(null)
  const thresholdReprocessTimeoutRef = React.useRef(null)
  const [error, setError] = React.useState('')
  const [exportedPreview, setExportedPreview] = React.useState('')
  const [bodyPhotoName, setBodyPhotoName] = React.useState('')
  const [overlayName, setOverlayName] = React.useState('')
  const [hasBodyPhoto, setHasBodyPhoto] = React.useState(false)
  const [hasOverlay, setHasOverlay] = React.useState(false)
  const [isWarping, setIsWarping] = React.useState(false)
  const [samplingMode, setSamplingMode] = React.useState('crisp')
  const [lineThreshold, setLineThreshold] = React.useState(DEFAULT_THRESHOLD)
  const [overlayMetrics, setOverlayMetrics] = React.useState(null)
  const bodyPhotoInputRef = React.useRef(null)
  const overlayInputRef = React.useRef(null)

  React.useEffect(() => {
    void ensureOpenCvScript().catch(() => {})
  }, [])

  const readFileAsDataURL = async (file) => {
    return await new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result)
      reader.onerror = () => reject(new Error('Failed to read file.'))
      reader.readAsDataURL(file)
    })
  }

  const loadImageElement = async (src) => {
    return await new Promise((resolve, reject) => {
      const image = new window.Image()
      image.crossOrigin = 'anonymous'
      image.onload = () => resolve(image)
      image.onerror = () => reject(new Error('Failed to load image source.'))
      image.src = src
    })
  }

  const loadBitmapFromFile = async (file) => {
    if (typeof window.createImageBitmap === 'function') {
      try {
        return await window.createImageBitmap(file, { resizeQuality: 'pixelated' })
      } catch {
        return await window.createImageBitmap(file, { resizeQuality: 'high' })
      }
    }
    const src = await readFileAsDataURL(file)
    return await loadImageElement(src)
  }

  const processTattooSource = async (rawSrc, threshold = lineThreshold) => {
    const image = await loadImageElement(rawSrc)
    const canvas = document.createElement('canvas')
    canvas.width = image.naturalWidth || image.width
    canvas.height = image.naturalHeight || image.height
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      return rawSrc
    }

    ctx.imageSmoothingEnabled = false
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height)
    const extracted = extractTattooInk(imageData, threshold)
    const softened = softEdgePass(extracted, canvas.width, canvas.height)
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.putImageData(softened, 0, 0)
    return canvas.toDataURL('image/png')
  }

  const processWarpedTattooCanvas = React.useCallback((canvas, threshold = lineThreshold) => {
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      return canvas.toDataURL('image/png')
    }

    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height)
    const normalized = normalizeWarpedTattoo(imageData, threshold)
    const softened = softEdgePass(normalized, canvas.width, canvas.height)
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.putImageData(softened, 0, 0)
    return canvas.toDataURL('image/png')
  }, [lineThreshold])

  const clearLivePreviewTimer = React.useCallback(() => {
    if (livePreviewTimeoutRef.current) {
      window.clearTimeout(livePreviewTimeoutRef.current)
      livePreviewTimeoutRef.current = null
    }
  }, [])

  const clearSelectionHideTimer = React.useCallback(() => {
    if (selectionHideTimeoutRef.current) {
      window.clearTimeout(selectionHideTimeoutRef.current)
      selectionHideTimeoutRef.current = null
    }
  }, [])

  const clearInteractionFrame = React.useCallback(() => {
    if (interactionFrameRef.current) {
      window.cancelAnimationFrame(interactionFrameRef.current)
      interactionFrameRef.current = null
    }
  }, [])

  const clearThresholdReprocessTimer = React.useCallback(() => {
    if (thresholdReprocessTimeoutRef.current) {
      window.clearTimeout(thresholdReprocessTimeoutRef.current)
      thresholdReprocessTimeoutRef.current = null
    }
  }, [])

  const setOverlayHandleVisibility = React.useCallback((object, visible) => {
    if (!object || object.type !== 'image' || !object.data?.originalSrc) return
    object.set({
      hasControls: visible,
      hasBorders: visible,
      selectable: true,
      evented: true,
      cornerColor: 'rgba(34,211,238,0.55)',
      borderColor: 'rgba(34,211,238,0.55)',
    })
    if (object.controls?.mtr) {
      object.controls.mtr.visible = false
    }
  }, [])

  const updatePrepLayer = React.useCallback((tattooObject) => {
    const fabricCanvas = fabricCanvasRef.current
    if (!fabricCanvas) return

    const existingPrep = getPrepLayer(fabricCanvas)
    if (existingPrep) {
      fabricCanvas.remove(existingPrep)
      fabricCanvas.renderAll()
    }
  }, [])

  const applyTattooAppearance = React.useCallback((tattooObject) => {
    if (!tattooObject) return
    tattooObject.set({
      globalCompositeOperation: 'source-over',
      opacity: 0.88,
      objectCaching: false,
    })
    tattooObject.filters = []
    tattooObject.applyFilters()
    updatePrepLayer(tattooObject)
  }, [updatePrepLayer])

  const reprocessTattooObject = React.useCallback(async (target) => {
    const fabricCanvas = fabricCanvasRef.current
    if (!fabricCanvas || !target?.data?.originalRawSrc) return

    const previousState = {
      left: target.left,
      top: target.top,
      angle: target.angle,
      originX: target.originX,
      originY: target.originY,
      width: Math.max(1, target.getScaledWidth()),
      height: Math.max(1, target.getScaledHeight()),
    }

    const processedSrc = await processTattooSource(target.data.originalRawSrc, lineThreshold)

    await new Promise((resolve) => {
      target.setSrc(processedSrc, () => {
        const nextWidth = Math.max(1, target.width || target.getElement?.()?.naturalWidth || 1)
        const nextHeight = Math.max(1, target.height || target.getElement?.()?.naturalHeight || 1)
        target.set({
          left: previousState.left,
          top: previousState.top,
          angle: previousState.angle,
          originX: previousState.originX,
          originY: previousState.originY,
          scaleX: previousState.width / nextWidth,
          scaleY: previousState.height / nextHeight,
          globalCompositeOperation: 'source-over',
          opacity: 0.88,
          data: {
            ...target.data,
            originalSrc: processedSrc,
            isWarped: target.data?.isWarped ?? false,
          },
        })
        applyTattooAppearance(target)
        target.setCoords()
        fabricCanvas.requestRenderAll()
        resolve()
      }, { crossOrigin: 'anonymous' })
    })
  }, [applyTattooAppearance, lineThreshold])

  const syncOverlayMetrics = React.useCallback((target) => {
    const metrics = target
      ? buildOverlayMetrics(target, sizePresets, baseRatePerSquareInch)
      : null
    setOverlayMetrics(metrics)
    return metrics
  }, [baseRatePerSquareInch, sizePresets])
  React.useEffect(() => {
    syncOverlayMetricsRef.current = syncOverlayMetrics
  }, [syncOverlayMetrics])

  const applySizePresetToOverlay = React.useCallback((target, presetId) => {
    const preset = sizePresets.find((entry) => entry.id === presetId)
    if (!target || !preset?.targetInches) return

    const elementWidth = target.width || target.getElement?.()?.naturalWidth || 1
    const elementHeight = target.height || target.getElement?.()?.naturalHeight || 1
    const targetPixels = preset.targetInches * PIXELS_PER_INCH

    if (elementWidth >= elementHeight) {
      target.scaleToWidth(targetPixels)
    } else {
      target.scaleToHeight(targetPixels)
    }

    const isTinyLocked = preset.id === 'tiny'
    target.set({
      lockScalingX: isTinyLocked,
      lockScalingY: isTinyLocked,
      lockUniScaling: isTinyLocked,
    })

    target.setCoords()
    syncOverlayMetrics(target)
  }, [sizePresets, syncOverlayMetrics])

  const enforceOverlaySizeRules = React.useCallback((target) => {
    const preset = sizePresets.find((entry) => entry.id === selectedSizePresetId)
    if (!target || !preset) return

    const metrics = buildOverlayMetrics(target, sizePresets, baseRatePerSquareInch)
    if (!metrics) return

    const longestSideInches = Math.max(metrics.widthInches, metrics.heightInches)
    const smallestPreset = sizePresets.reduce((smallest, entry) => {
      if (!entry || typeof entry.minInches !== 'number') return smallest
      if (!smallest || entry.minInches < smallest.minInches) return entry
      return smallest
    }, null)
    const largestPreset = sizePresets.reduce((largest, entry) => {
      if (!entry || typeof entry.maxInches !== 'number') return largest
      if (!largest || entry.maxInches > largest.maxInches) return entry
      return largest
    }, null)

    const clampOverlayToLongestSide = (nextLongestSide) => {
      const ratio = nextLongestSide / Math.max(longestSideInches, 0.001)
      target.scaleX *= ratio
      target.scaleY *= ratio
      target.setCoords()
      syncOverlayMetrics(target)
    }

    if (smallestPreset && longestSideInches < smallestPreset.minInches) {
      clampOverlayToLongestSide(smallestPreset.minInches)
      if (onSizePresetAutoChange && selectedSizePresetId !== smallestPreset.id) {
        onSizePresetAutoChange(smallestPreset.id)
      }
      return
    }

    if (largestPreset && longestSideInches > largestPreset.maxInches) {
      clampOverlayToLongestSide(largestPreset.maxInches)
      if (onSizePresetAutoChange && selectedSizePresetId !== largestPreset.id) {
        onSizePresetAutoChange(largestPreset.id)
      }
      return
    }

    const detectedPreset = getDetectedSizeCategory(longestSideInches, sizePresets)
    if (detectedPreset?.id && detectedPreset.id !== preset.id) {
      target.set({
        lockScalingX: false,
        lockScalingY: false,
        lockUniScaling: false,
      })
      syncOverlayMetrics(target)
      if (onSizePresetAutoChange) {
        onSizePresetAutoChange(detectedPreset.id)
      }
      return
    }

    if (preset.id === 'tiny') {
      target.set({
        lockScalingX: true,
        lockScalingY: true,
        lockUniScaling: true,
      })
      syncOverlayMetrics(target)
      return
    }

    let nextLongestSide = longestSideInches
    if (typeof preset.minInches === 'number' && nextLongestSide < preset.minInches) {
      nextLongestSide = preset.minInches
    }
    if (typeof preset.maxInches === 'number' && nextLongestSide > preset.maxInches) {
      nextLongestSide = preset.maxInches
    }

    if (nextLongestSide !== longestSideInches) {
      clampOverlayToLongestSide(nextLongestSide)
    }

    target.set({
      lockScalingX: false,
      lockScalingY: false,
      lockUniScaling: false,
    })
    syncOverlayMetrics(target)
  }, [
    baseRatePerSquareInch,
    onSizePresetAutoChange,
    selectedSizePresetId,
    sizePresets,
    syncOverlayMetrics,
  ])
  React.useEffect(() => {
    enforceOverlaySizeRulesRef.current = enforceOverlaySizeRules
  }, [enforceOverlaySizeRules])
  React.useEffect(() => {
    updatePrepLayerRef.current = updatePrepLayer
  }, [updatePrepLayer])
  React.useEffect(() => {
    setOverlayHandleVisibilityRef.current = setOverlayHandleVisibility
  }, [setOverlayHandleVisibility])

  React.useEffect(() => {
    if (!canvasRef.current) return

    const fabricCanvas = new fabric.Canvas(canvasRef.current, {
      backgroundColor: '#081018',
      preserveObjectStacking: true,
      selection: true,
    })

    fabric.Object.prototype.transparentCorners = false

    fabricCanvasRef.current = fabricCanvas

    const hideHandles = () => {
      fabricCanvas.discardActiveObject()
      fabricCanvas.renderAll()
    }

    const showHandlesForActive = () => {
      clearSelectionHideTimer()
      const active = fabricCanvas.getActiveObject()
      setOverlayHandleVisibilityRef.current?.(active, true)
      updatePrepLayerRef.current?.(active)
      syncOverlayMetricsRef.current?.(active)
      fabricCanvas.requestRenderAll()
    }

    const syncPrepLayer = (event) => {
      const target = event?.target || fabricCanvas.getActiveObject()
      enforceOverlaySizeRulesRef.current?.(target)
      updatePrepLayerRef.current?.(target)
      syncOverlayMetricsRef.current?.(target)
    }

    const scheduleInteractionSync = (event) => {
      const target = event?.target || fabricCanvas.getActiveObject()

      clearSelectionHideTimer()
      setOverlayHandleVisibilityRef.current?.(target, true)

      if (interactionFrameRef.current) return

      interactionFrameRef.current = window.requestAnimationFrame(() => {
        interactionFrameRef.current = null
        enforceOverlaySizeRulesRef.current?.(target)
        updatePrepLayerRef.current?.(target)
        syncOverlayMetricsRef.current?.(target)
        fabricCanvas.requestRenderAll()
      })
    }

    const scheduleHideHandles = () => {
      clearSelectionHideTimer()
      selectionHideTimeoutRef.current = window.setTimeout(hideHandles, HANDLE_IDLE_MS)
    }

    fabricCanvas.on('selection:created', showHandlesForActive)
    fabricCanvas.on('selection:updated', showHandlesForActive)
    fabricCanvas.on('object:moving', scheduleInteractionSync)
    fabricCanvas.on('object:scaling', scheduleInteractionSync)
    fabricCanvas.on('object:modified', syncPrepLayer)
    fabricCanvas.on('mouse:up', scheduleHideHandles)

    return () => {
      clearLivePreviewTimer()
      clearSelectionHideTimer()
      clearInteractionFrame()
      fabricCanvas.off('selection:created', showHandlesForActive)
      fabricCanvas.off('selection:updated', showHandlesForActive)
      fabricCanvas.off('object:moving', scheduleInteractionSync)
      fabricCanvas.off('object:scaling', scheduleInteractionSync)
      fabricCanvas.off('object:modified', syncPrepLayer)
      fabricCanvas.off('mouse:up', scheduleHideHandles)
      fabricCanvas.dispose()
      fabricCanvasRef.current = null
    }
  }, [clearInteractionFrame, clearLivePreviewTimer, clearSelectionHideTimer])

  React.useEffect(() => {
    const fabricCanvas = fabricCanvasRef.current
    if (!fabricCanvas) return
    const tattooObject = getSelectableTattooOverlay(fabricCanvas)
    updatePrepLayer(tattooObject)
    if (tattooObject) {
      applyTattooAppearance(tattooObject)
      syncOverlayMetrics(tattooObject)
      fabricCanvas.renderAll()
    } else {
      setOverlayMetrics(null)
    }
  }, [applyTattooAppearance, syncOverlayMetrics, updatePrepLayer])

  React.useEffect(() => {
    const fabricCanvas = fabricCanvasRef.current
    if (!fabricCanvas) return

    clearThresholdReprocessTimer()
    thresholdReprocessTimeoutRef.current = window.setTimeout(() => {
      thresholdReprocessTimeoutRef.current = null

      const overlays = fabricCanvas
        .getObjects()
        .filter((object) => object?.type === 'image' && object?.data?.originalRawSrc)

      overlays.forEach((overlay) => {
        void reprocessTattooObject(overlay)
      })
    }, 180)

    return () => {
      clearThresholdReprocessTimer()
    }
  }, [clearThresholdReprocessTimer, lineThreshold, reprocessTattooObject])

  React.useEffect(() => {
    const fabricCanvas = fabricCanvasRef.current
    if (!fabricCanvas || !selectedSizePresetId) return

    const activeOverlay = getSelectableTattooOverlay(fabricCanvas)
    if (!activeOverlay) return

    if (sizeSelectionSource === 'auto') {
      const preset = sizePresets.find((entry) => entry.id === selectedSizePresetId)
      const isTinyLocked = preset?.id === 'tiny'
      activeOverlay.set({
        lockScalingX: isTinyLocked,
        lockScalingY: isTinyLocked,
        lockUniScaling: isTinyLocked,
      })
      syncOverlayMetrics(activeOverlay)
    } else {
      applySizePresetToOverlay(activeOverlay, selectedSizePresetId)
    }
    fabricCanvas.setActiveObject(activeOverlay)
    fabricCanvas.requestRenderAll()
  }, [
    applySizePresetToOverlay,
    selectedSizePresetId,
    sizePresets,
    sizeSelectionSource,
    syncOverlayMetrics,
  ])

  React.useEffect(() => {
    if (onExportChange) {
      onExportChange(exportedPreview)
    }
  }, [exportedPreview, onExportChange])

  React.useEffect(() => {
    if (onMetricsChange) {
      onMetricsChange(overlayMetrics)
    }
  }, [onMetricsChange, overlayMetrics])

  const setBodyPhoto = async (file) => {
    const fabricCanvas = fabricCanvasRef.current
    if (!fabricCanvas || !file) return

    setError('')
    setBodyPhotoName(file.name || '')
    try {
      const src = await readFileAsDataURL(file)
      await new Promise((resolve, reject) => {
        fabric.Image.fromURL(
          src,
          (img) => {
            if (!img) {
              reject(new Error('Unable to load body photo.'))
              return
            }
            const sourceWidth = img.width || img.getElement?.()?.naturalWidth || 1
            const sourceHeight = img.height || img.getElement?.()?.naturalHeight || 1
            const containScale = Math.min(
              1,
              Math.min(
                CANVAS_WIDTH / Math.max(1, sourceWidth),
                CANVAS_HEIGHT / Math.max(1, sourceHeight)
              )
            )
            img.set({
              selectable: false,
              evented: false,
              hoverCursor: 'default',
              originX: 'left',
              originY: 'top',
              scaleX: containScale,
              scaleY: containScale,
              left: (CANVAS_WIDTH - sourceWidth * containScale) / 2,
              top: (CANVAS_HEIGHT - sourceHeight * containScale) / 2,
            })
            fabricCanvas.setBackgroundColor('#081018', fabricCanvas.renderAll.bind(fabricCanvas))
            fabricCanvas.setBackgroundImage(img, fabricCanvas.renderAll.bind(fabricCanvas))
            fabricCanvas.renderAll()
            setHasBodyPhoto(true)
            resolve()
          },
          { crossOrigin: 'anonymous' }
        )
      })
    } catch (e) {
      setError(e?.message || 'Failed to set body photo.')
    }
  }

  const addTattooOverlay = async (file) => {
    const fabricCanvas = fabricCanvasRef.current
    if (!fabricCanvas || !file) return

    setError('')
    setOverlayName(file.name || '')
    try {
      const rawSrc = await readFileAsDataURL(file)
      const src = await processTattooSource(rawSrc, lineThreshold)
      await new Promise((resolve, reject) => {
        fabric.Image.fromURL(
          src,
          (img) => {
            if (!img) {
              reject(new Error('Unable to load tattoo overlay image.'))
              return
            }

            img.set({
              left: CANVAS_WIDTH / 2,
              top: CANVAS_HEIGHT / 2,
              originX: 'center',
              originY: 'center',
              cornerColor: 'rgba(34,211,238,0.55)',
              borderColor: 'rgba(34,211,238,0.55)',
              transparentCorners: false,
              cornerSize: 10,
              cornerStyle: 'circle',
              padding: 6,
              borderScaleFactor: 1.5,
              lockRotation: true,
              hasRotatingPoint: false,
              centeredRotation: false,
              hasControls: false,
              hasBorders: false,
              selectable: true,
              evented: true,
              objectCaching: false,
              data: {
                originalSrc: src,
                originalRawSrc: rawSrc,
                isWarped: false,
                warpLevel: 0,
              },
            })
            img.scaleToWidth(TATTOO_OVERLAY_WIDTH)
            img.opacity = 0.9
            img.globalCompositeOperation = 'source-over'
            if (img.controls?.mtr) {
              img.controls.mtr.visible = false
            }

            fabricCanvas.add(img)
            fabricCanvas.setActiveObject(img)
            applyTattooAppearance(img)
            setOverlayHandleVisibility(img, true)
            applySizePresetToOverlay(img, selectedSizePresetId)
            fabricCanvas.renderAll()
            setHasOverlay(true)
            syncOverlayMetrics(img)
            resolve()
          },
          { crossOrigin: 'anonymous' }
        )
      })
    } catch (e) {
      setError(e?.message || 'Failed to add tattoo overlay.')
    }
  }

  const removeSelectedOverlay = () => {
    const fabricCanvas = fabricCanvasRef.current
    if (!fabricCanvas) return
    const active = fabricCanvas.getActiveObject()
    if (!active) return
    clearLivePreviewTimer()
    clearSelectionHideTimer()
    livePreviewTokenRef.current += 1
    fabricCanvas.remove(active)
    fabricCanvas.discardActiveObject()
    fabricCanvas.renderAll()
    const remainingImageOverlay = fabricCanvas
      .getObjects()
      .some((object) => object?.type === 'image' && object?.data?.originalSrc)
    setHasOverlay(remainingImageOverlay)
    if (!remainingImageOverlay) {
      setOverlayMetrics(null)
    }
  }

  const rotateSelectedOverlay = (deltaDegrees) => {
    const fabricCanvas = fabricCanvasRef.current
    if (!fabricCanvas) return

    const active = getSelectableTattooOverlay(fabricCanvas)
    if (!active) {
      setError('Add a tattoo overlay first.')
      return
    }

    setError('')
    clearSelectionHideTimer()
    const nextAngle = (active.angle || 0) + deltaDegrees
    active.rotate(nextAngle)
    active.setCoords()
    fabricCanvas.setActiveObject(active)
    setOverlayHandleVisibility(active, true)
    updatePrepLayer(active)
    syncOverlayMetrics(active)
    fabricCanvas.requestRenderAll()
  }

  const renderWarpedOverlay = React.useCallback(async (target, options = {}) => {
    const { manual = false } = options
    const fabricCanvas = fabricCanvasRef.current
    const backgroundImage = fabricCanvas?.backgroundImage

    if (!fabricCanvas || !target || target.type !== 'image' || !backgroundImage?.getElement?.()) {
      return null
    }

    const sourceSrc =
      target.data?.originalRawSrc ||
      target.data?.originalSrc ||
      target.getSrc?.() ||
      target.getElement?.()?.src
    const sourceElement = sourceSrc ? await loadImageElement(sourceSrc) : target.getElement?.()
    const srcW = sourceElement?.naturalWidth || sourceElement?.width
    const srcH = sourceElement?.naturalHeight || sourceElement?.height
    if (!sourceElement || !srcW || !srcH) {
      throw new Error('Invalid overlay source for warping.')
    }

    const sourceCanvas = document.createElement('canvas')
    sourceCanvas.width = srcW
    sourceCanvas.height = srcH
    const sourceCtx = sourceCanvas.getContext('2d')
    if (!sourceCtx) {
      throw new Error('Failed to initialize tattoo source context.')
    }
    sourceCtx.imageSmoothingEnabled = samplingMode !== 'crisp'
    sourceCtx.imageSmoothingQuality = samplingMode === 'detailed' ? 'high' : 'low'
    sourceCtx.clearRect(0, 0, srcW, srcH)
    sourceCtx.drawImage(sourceElement, 0, 0, srcW, srcH)
    const sourceImageData = sourceCtx.getImageData(0, 0, srcW, srcH)

    if (!manual) {
      return {
        dataUrl: sourceCanvas.toDataURL('image/png'),
      }
    }

    const bodyReference = renderBodyPhotoToCanvas(backgroundImage)
    if (!bodyReference) {
      throw new Error('Failed to render body photo reference.')
    }

    const placement = getBodyPlacementFromObject(target)
    const skinMask = buildSkinMask(bodyReference.imageData)
    const warpedImageData = warpTattooBySkinGradients({
      sourceImageData,
      skinImageData: bodyReference.imageData,
      skinMask,
      sourceWidth: srcW,
      sourceHeight: srcH,
      placement,
      warpStrength: WARP_STRENGTH,
      samplingMode,
    })
    sourceCtx.clearRect(0, 0, srcW, srcH)
    sourceCtx.putImageData(warpedImageData, 0, 0)

    return {
      dataUrl: processWarpedTattooCanvas(sourceCanvas, lineThreshold),
    }
  }, [lineThreshold, processWarpedTattooCanvas, samplingMode])

  const updateObjectWithWarpedSource = React.useCallback(async (target, options = {}) => {
    const { preview = false, manual = false, suppressErrors = false } = options
    const fabricCanvas = fabricCanvasRef.current

    if (!fabricCanvas || !target || target.type !== 'image') {
      return
    }
    if (target.data?.isWarpRendering) {
      return
    }

    target.data = {
      ...target.data,
      isWarpRendering: true,
    }
    setIsWarping(true)

    const previousState = {
      left: target.left,
      top: target.top,
      angle: target.angle,
      originX: target.originX,
      originY: target.originY,
      width: Math.max(1, target.getScaledWidth()),
      height: Math.max(1, target.getScaledHeight()),
      opacity: target.opacity,
      globalCompositeOperation: target.globalCompositeOperation,
    }

    try {
      const warpedResult = await renderWarpedOverlay(target, { preview, manual })
      if (!warpedResult?.dataUrl) return

      await new Promise((resolve, reject) => {
        target.setSrc(
          warpedResult.dataUrl,
          () => {
            const nextWidth = Math.max(1, target.width || target.getElement?.()?.naturalWidth || 1)
            const nextHeight = Math.max(1, target.height || target.getElement?.()?.naturalHeight || 1)

            target.set({
              objectCaching: false,
              dirty: true,
              left: previousState.left,
              top: previousState.top,
              angle: previousState.angle,
              originX: previousState.originX,
              originY: previousState.originY,
              scaleX: previousState.width / nextWidth,
              scaleY: previousState.height / nextHeight,
              opacity: 0.88,
              globalCompositeOperation: 'source-over',
              data: {
                ...target.data,
                originalSrc: target.data?.originalSrc,
                originalRawSrc: target.data?.originalRawSrc,
                isPreviewWarped: preview,
                isWarped: true,
                warpLevel: target.data?.warpLevel ?? 0,
              },
            })
            applyTattooAppearance(target)
            target.setCoords()
            fabricCanvas.setActiveObject(target)
            setOverlayHandleVisibility(target, true)
            syncOverlayMetrics(target)
            fabricCanvas.requestRenderAll()
            resolve()
          },
          { crossOrigin: 'anonymous' }
        )
      })
    } catch (e) {
      if (!suppressErrors) {
        setError(e?.message || 'Failed to warp selected overlay.')
      }
    } finally {
      target.data = {
        ...target.data,
        isWarpRendering: false,
      }
      setIsWarping(false)
    }
  }, [applyTattooAppearance, renderWarpedOverlay, setOverlayHandleVisibility, syncOverlayMetrics])

  const applyBodyCurveWarp = async () => {
    const fabricCanvas = fabricCanvasRef.current
    if (!fabricCanvas) return
    const active = getSelectableTattooOverlay(fabricCanvas)
    const backgroundImage = fabricCanvas.backgroundImage
    if (!active) {
      setError('Add a tattoo overlay first.')
      return
    }
    if (active.type !== 'image') {
      setError('Only image overlays can be warped.')
      return
    }
    if (!backgroundImage?.getElement?.()) {
      setError('Upload a body photo before applying skin warp.')
      return
    }

    setError('')
    clearLivePreviewTimer()
    clearSelectionHideTimer()
    livePreviewTokenRef.current += 1
    active.data = {
      ...active.data,
      warpLevel: clamp((active.data?.warpLevel ?? 0) + 1, 1, 3),
    }
    fabricCanvas.setActiveObject(active)
    setOverlayHandleVisibility(active, true)
    fabricCanvas.requestRenderAll()
    await updateObjectWithWarpedSource(active, { preview: false, manual: true })
  }

  const exportPreview = () => {
    const fabricCanvas = fabricCanvasRef.current
    if (!fabricCanvas) return ''
    setError('')

    try {
      const activeObject = fabricCanvas.getActiveObject()
      if (activeObject) {
        activeObject.set({
          selectable: false,
          evented: false,
          hasControls: false,
          hasBorders: false,
        })
      }
      fabricCanvas.discardActiveObject()
      fabricCanvas.renderAll()
      const dataURL = fabricCanvas.toDataURL({
        format: 'png',
        quality: 1,
      })
      setExportedPreview(dataURL)
      if (activeObject) {
        activeObject.set({
          selectable: true,
          evented: true,
          hasControls: false,
          hasBorders: false,
        })
        fabricCanvas.renderAll()
      }
      return dataURL
    } catch (e) {
      setError(e?.message || 'Failed to export preview.')
      return ''
    }
  }

  const handleUseDesign = () => {
    const dataURL = exportPreview()
    if (embedded && onConfirm && dataURL) {
      onConfirm(dataURL)
    }
  }

  return (
    <div className={embedded ? 'space-y-4' : 'space-y-6 pb-10'}>
      {!embedded ? (
        <header className="border-b border-white/10 pb-5">
          <p className="text-xs font-semibold uppercase tracking-[0.22em] text-cyan-300/90">
            Preview Studio
          </p>
          <h1 className="mt-2 font-serif text-3xl text-white">Tattoo Preview Tool</h1>
          <p className="mt-2 text-sm text-white/65">
            Upload a body photo, place tattoo overlays, then export your preview for inquiry.
          </p>
        </header>
      ) : null}

      {error ? (
        <div className="rounded-xl border border-cyan-400/25 bg-cyan-500/8 px-4 py-3 text-sm text-cyan-50/85">
          {error}
        </div>
      ) : null}

      <section className="space-y-6">
        <div className="rounded-[26px] border border-cyan-400/10 bg-[linear-gradient(180deg,rgba(9,13,20,0.94),rgba(7,10,16,0.98))] p-5 shadow-[0_0_0_1px_rgba(103,232,249,0.03)]">
          <div className="mb-5 flex flex-col gap-4 xl:flex-row xl:items-end xl:justify-between">
            <div>
              <p className="text-xs font-semibold uppercase tracking-[0.22em] text-cyan-300/85">
                Live Preview
              </p>
              <h2 className="mt-2 text-2xl font-semibold text-white">
                Place, resize, and warp the tattoo directly on the body photo
              </h2>
              <p className="mt-2 max-w-3xl text-sm leading-6 text-white/50">
                Start with a body photo, add your tattoo artwork, and fine-tune the placement until the preview looks
                natural and ready for the booking request.
              </p>
            </div>
            <div className="flex flex-wrap gap-2 text-xs text-white/40">
              <span className="rounded-full border border-white/10 px-3 py-1">Drag to position</span>
              <span className="rounded-full border border-white/10 px-3 py-1">Scale from corners</span>
              <span className="rounded-full border border-white/10 px-3 py-1">Warp for skin fit</span>
            </div>
          </div>

          <div className="relative overflow-hidden rounded-[22px] border border-cyan-400/10 bg-[#05080c] p-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]">
            {!hasBodyPhoto ? (
              <div className="pointer-events-none absolute inset-3 z-10 flex items-center justify-center rounded-[18px] border border-dashed border-cyan-400/12 bg-[radial-gradient(circle_at_top,rgba(34,211,238,0.08),transparent_42%),linear-gradient(180deg,rgba(255,255,255,0.02),rgba(255,255,255,0))]">
                <div className="max-w-md px-6 text-center">
                  <ImageUp className="mx-auto h-10 w-10 text-cyan-300/75" />
                  <h3 className="mt-4 text-xl font-semibold text-white">Your preview starts here</h3>
                  <p className="mt-2 text-sm leading-6 text-white/45">
                    Upload a body photo, then add a tattoo artwork file to start building the mockup on the canvas.
                  </p>
                </div>
              </div>
            ) : null}
            <canvas
              ref={canvasRef}
              width={CANVAS_WIDTH}
              height={CANVAS_HEIGHT}
              className="relative z-0 block h-auto w-full"
              style={{ imageRendering: samplingMode === 'crisp' ? 'crisp-edges' : 'auto' }}
            />
          </div>
        </div>

        <div className={`grid gap-6 xl:items-start ${embedded ? 'xl:grid-cols-[1fr_1fr]' : 'xl:grid-cols-[1.05fr_0.95fr]'}`}>
          <div className="grid content-start gap-4 self-start">
            <div className="rounded-[26px] border border-cyan-400/10 bg-[#0f141c] p-4 shadow-[0_0_0_1px_rgba(103,232,249,0.03)]">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-[0.22em] text-white/40">Preview Tools</p>
                  <h3 className="mt-2 text-xl font-semibold text-white">Build your mockup</h3>
                  <p className="mt-2 text-sm leading-6 text-white/45">
                    Upload your files, tune the ink rendering, and adjust the tattoo directly on the preview canvas.
                  </p>
                </div>
                {exportedPreview ? (
                  <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-xs text-emerald-300">
                    Ready
                  </span>
                ) : null}
              </div>

              <div className="mt-5 grid gap-4 xl:grid-cols-2">
                <div className="rounded-2xl border border-cyan-400/8 bg-[#111827] p-4">
                  <div className="mb-3 flex items-center gap-2 text-sm font-medium text-white">
                    <UploadCloud className="h-4 w-4 text-cyan-300" />
                    1. Upload body photo
                  </div>
                  <input
                    ref={bodyPhotoInputRef}
                    type="file"
                    accept="image/*"
                    onChange={(e) => setBodyPhoto(e.target.files?.[0])}
                    className="hidden"
                  />
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() => bodyPhotoInputRef.current?.click()}
                      className="rounded-xl border border-cyan-400/30 bg-cyan-400 px-4 py-2.5 text-sm font-semibold text-[#04131a] transition hover:bg-cyan-300 hover:shadow-[0_0_24px_rgba(34,211,238,0.18)]"
                    >
                      Choose body photo
                    </button>
                    <span className="min-w-0 flex-1 truncate text-sm text-white/55">
                      {bodyPhotoName || 'No file selected'}
                    </span>
                  </div>
                  <p className="mt-3 min-h-5 text-xs text-white/35">
                    {bodyPhotoName || 'No body photo selected yet.'}
                  </p>
                </div>

                <div className="rounded-2xl border border-cyan-400/8 bg-[#111827] p-4">
                  <div className="mb-3 flex items-center gap-2 text-sm font-medium text-white">
                    <ImagePlus className="h-4 w-4 text-cyan-300" />
                    2. Add tattoo artwork
                  </div>
                  <input
                    ref={overlayInputRef}
                    type="file"
                    accept="image/*"
                    onChange={(e) => addTattooOverlay(e.target.files?.[0])}
                    className="hidden"
                  />
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() => overlayInputRef.current?.click()}
                      className="rounded-xl border border-white/12 bg-white/8 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-white/14"
                    >
                      Choose tattoo file
                    </button>
                    <span className="min-w-0 flex-1 truncate text-sm text-white/55">
                      {overlayName || 'No file selected'}
                    </span>
                  </div>
                  <p className="mt-3 min-h-5 text-xs text-white/35">
                    {overlayName || 'No tattoo overlay selected yet.'}
                  </p>
                </div>
              </div>

              <div className="mt-4 flex flex-wrap items-center gap-3">
                <span className="text-xs font-semibold uppercase tracking-[0.18em] text-white/40">
                  Tattoo render mode
                </span>
                <div className="inline-flex rounded-xl border border-cyan-400/10 bg-[#111827] p-1">
                  <button
                    type="button"
                    onClick={() => setSamplingMode('crisp')}
                    className={`rounded-lg px-3 py-2 text-xs font-medium transition ${
                      samplingMode === 'crisp'
                        ? 'bg-cyan-400 text-[#04131a]'
                        : 'text-white/60 hover:bg-white/8 hover:text-white'
                    }`}
                  >
                    Ink-heavy
                  </button>
                  <button
                    type="button"
                    onClick={() => setSamplingMode('detailed')}
                    className={`rounded-lg px-3 py-2 text-xs font-medium transition ${
                      samplingMode === 'detailed'
                        ? 'bg-cyan-400 text-[#04131a]'
                        : 'text-white/60 hover:bg-white/8 hover:text-white'
                    }`}
                  >
                    Fine-line
                  </button>
                </div>
              </div>

              <label className="mt-4 block">
                <span className="text-xs font-semibold uppercase tracking-[0.18em] text-white/40">
                  Ink threshold
                </span>
                <input
                  type="range"
                  min="80"
                  max="180"
                  step="1"
                  value={lineThreshold}
                  onChange={(e) => setLineThreshold(Number(e.target.value))}
                  className="mt-3 w-full accent-cyan-400"
                />
                <span className="mt-2 block text-xs text-white/45">{lineThreshold}</span>
              </label>

              <div className="mt-4">
                <div className="rounded-2xl border border-cyan-400/8 bg-[#111827] px-4 py-4">
                  <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-white/35">Current size</p>
                  <p className="mt-2 text-lg font-semibold text-white">
                    {overlayMetrics
                      ? `${overlayMetrics.widthInches.toFixed(1)}" x ${overlayMetrics.heightInches.toFixed(1)}"`
                      : 'Add overlay'}
                  </p>
                </div>
              </div>

              <div className="mt-3 grid gap-3 md:grid-cols-2">
                <button
                  type="button"
                  onClick={() => rotateSelectedOverlay(-15)}
                  disabled={!hasOverlay}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-white/15 px-4 py-3 text-sm font-medium text-white/75 transition hover:border-white/25 hover:text-white disabled:cursor-not-allowed disabled:border-white/8 disabled:text-white/25"
                >
                  <RotateCcw className="h-4 w-4" />
                  Rotate Left
                </button>

                <button
                  type="button"
                  onClick={() => rotateSelectedOverlay(15)}
                  disabled={!hasOverlay}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-white/15 px-4 py-3 text-sm font-medium text-white/75 transition hover:border-white/25 hover:text-white disabled:cursor-not-allowed disabled:border-white/8 disabled:text-white/25"
                >
                  <RotateCw className="h-4 w-4" />
                  Rotate Right
                </button>

                <button
                  type="button"
                  onClick={applyBodyCurveWarp}
                  disabled={isWarping || !hasBodyPhoto || !hasOverlay}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-cyan-400/28 bg-cyan-400/10 px-4 py-3 text-sm font-medium text-cyan-100 transition hover:bg-cyan-400/14"
                >
                  <ScanSearch className="h-4 w-4" />
                  {isWarping ? 'Warping...' : 'Apply Skin Warp'}
                </button>

                <button
                  type="button"
                  onClick={removeSelectedOverlay}
                  disabled={!hasOverlay}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-white/15 px-4 py-3 text-sm font-medium text-white/75 transition hover:border-white/25 hover:text-white"
                >
                  <Trash2 className="h-4 w-4" />
                  Remove Selected Overlay
                </button>
              </div>
            </div>
          </div>

          <div className="grid content-start gap-4 self-start">
            <div className="rounded-[26px] border border-cyan-400/10 bg-[#0f141c] p-4 shadow-[0_0_0_1px_rgba(103,232,249,0.03)]">
              <p className="text-sm font-medium text-white">Finalize preview</p>
              <p className="mt-1 text-sm leading-6 text-white/45">
                Export the current canvas once the placement looks right and use it for the booking request.
              </p>

              <div className="mt-4">
                <button
                  type="button"
                  onClick={handleUseDesign}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-cyan-400/30 bg-cyan-400 px-4 py-2.5 text-sm font-semibold text-[#04131a] transition hover:bg-cyan-300 hover:shadow-[0_0_24px_rgba(34,211,238,0.18)]"
                >
                  Use This Design
                </button>
              </div>
            </div>

            {exportedPreview ? (
              <section className="rounded-[24px] border border-emerald-500/20 bg-[#101311] p-4">
                <div className="flex items-start gap-3">
                  <CheckCircle2 className="mt-0.5 h-5 w-5 text-emerald-400" />
                  <div>
                    <h2 className="text-lg font-semibold text-white">Preview ready</h2>
                    <p className="mt-1 text-sm text-white/55">
                      This export is saved as the design preview for the booking flow.
                    </p>
                  </div>
                </div>
                <img
                  src={exportedPreview}
                  alt="Tattoo preview export"
                  loading="lazy"
                  decoding="async"
                  className="mt-3 w-full rounded-xl border border-white/10"
                />
              </section>
            ) : (
              <section className="rounded-[24px] border border-dashed border-white/10 bg-[#101010] p-4">
                <h2 className="text-lg font-semibold text-white">Export preview</h2>
                <p className="mt-2 text-sm leading-6 text-white/45">
                  Your finished preview will appear here after you click `Use This Design`.
                </p>
              </section>
            )}
          </div>
        </div>
      </section>
    </div>
  )
}
