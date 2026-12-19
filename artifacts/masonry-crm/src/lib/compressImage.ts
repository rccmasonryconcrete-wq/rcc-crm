// Shrinks a photo on the phone before it is sent, so uploads are quick on site.
const MAX_IMAGE_DIMENSION = 1600;
const IMAGE_QUALITY = 0.8;

export function compressImage(file: File): Promise<File> {
  return new Promise((resolve) => {
    if (!file.type.startsWith("image/") || file.type === "image/gif") {
      resolve(file);
      return;
    }
    const timeout = setTimeout(() => resolve(file), 10000);
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      clearTimeout(timeout);
      URL.revokeObjectURL(url);
      let { width, height } = img;
      if (width <= MAX_IMAGE_DIMENSION && height <= MAX_IMAGE_DIMENSION && file.size < 500_000) {
        resolve(file);
        return;
      }
      if (width > height && width > MAX_IMAGE_DIMENSION) {
        height = Math.round(height * (MAX_IMAGE_DIMENSION / width));
        width = MAX_IMAGE_DIMENSION;
      } else if (height > MAX_IMAGE_DIMENSION) {
        width = Math.round(width * (MAX_IMAGE_DIMENSION / height));
        height = MAX_IMAGE_DIMENSION;
      }
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) { resolve(file); return; }
      ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob(
        (blob) => {
          if (blob) {
            const newName = file.name.replace(/\.(heic|heif|png|webp)$/i, ".jpg");
            resolve(new File([blob], newName, { type: "image/jpeg" }));
          } else {
            resolve(file);
          }
        },
        "image/jpeg",
        IMAGE_QUALITY,
      );
    };
    img.onerror = () => { clearTimeout(timeout); URL.revokeObjectURL(url); resolve(file); };
    img.src = url;
  });
}
