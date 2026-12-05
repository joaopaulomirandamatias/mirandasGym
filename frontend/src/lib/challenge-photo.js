const MAX_SOURCE_BYTES = 25 * 1024 * 1024

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('Não foi possível abrir esta imagem. Escolha uma foto em outro formato.'))
    image.src = url
  })
}

function pngOf(canvas) {
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob)
    else reject(new Error('Não foi possível preparar a foto.'))
  }, 'image/png'))
}

function encodeBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',', 2)[1])
    reader.onerror = () => reject(new Error('Não foi possível preparar a foto.'))
    reader.readAsDataURL(blob)
  })
}

export async function prepareChallengePhoto(file, { photoBytes, maxDimension }) {
  if (file.size > MAX_SOURCE_BYTES) throw new Error('Escolha uma foto de até 25 MB para o check-in.')
  const url = URL.createObjectURL(file)
  const canvas = document.createElement('canvas')
  try {
    const image = await loadImage(url)
    const { naturalWidth: width, naturalHeight: height } = image
    const longest = Math.max(width, height)
    const context = canvas.getContext('2d')
    if (!context || !width || !height) throw new Error('Não foi possível preparar a foto.')

    // Rasterizar a foto em PNG também descarta os metadados do arquivo original.
    let side = Math.min(longest, maxDimension)
    while (side > 0) {
      canvas.width = Math.max(1, Math.round(width * side / longest))
      canvas.height = Math.max(1, Math.round(height * side / longest))
      context.drawImage(image, 0, 0, canvas.width, canvas.height)
      const png = await pngOf(canvas)
      if (png.size <= photoBytes) return await encodeBase64(png)
      side = Math.floor(side * 0.75)
    }
    throw new Error('Não foi possível reduzir a foto para o limite do desafio.')
  } finally {
    URL.revokeObjectURL(url)
    canvas.width = 0
    canvas.height = 0
  }
}
