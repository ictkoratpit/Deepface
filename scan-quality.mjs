// Conservative starting values. Validate with the cameras and enrolled users at each site.
const maxDistance = 0.40;
const minSeparation = 0.07;
export const stableFrames = 4;

export function bestDistinctMatch(descriptor, references) {
    const scores = references.map(({ docId, vector }) => {
        let squaredDistance = 0;
        for (let i = 0; i < vector.length; i++) {
            squaredDistance += (descriptor[i] - vector[i]) ** 2;
        }
        return { docId, distance: Math.sqrt(squaredDistance) };
    }).filter(result => Number.isFinite(result.distance)).sort((a, b) => a.distance - b.distance);
    const [best, next] = scores;
    if (!best || best.distance > maxDistance) return { status: 'unmatched' };
    if (next && next.distance - best.distance < minSeparation) return { status: 'ambiguous' };
    return { status: 'match', docId: best.docId };
}

export function meanLuminance({ data, width, height }, region = { x: 0, y: 0, width, height }) {
    const left = Math.max(0, Math.floor(region.x));
    const top = Math.max(0, Math.floor(region.y));
    const right = Math.min(width, Math.ceil(region.x + region.width));
    const bottom = Math.min(height, Math.ceil(region.y + region.height));
    let light = 0;
    let count = 0;
    for (let y = top; y < bottom; y += 2) {
        for (let x = left; x < right; x += 2) {
            const pixel = (y * width + x) * 4;
            light += 0.2126 * data[pixel] + 0.7152 * data[pixel + 1] + 0.0722 * data[pixel + 2];
            count++;
        }
    }
    return count ? light / count : 0;
}

export function checkFaceQuality(detections, pixels, frame) {
    if (detections.length > 1) return 'multiple';
    const [face] = detections;
    if (!face) return meanLuminance(pixels) < 55 ? 'dark' : 'missing';
    const { x, y, width, height } = face.detection.box;
    if (width < Math.min(frame.width, frame.height) * 0.15) return 'far';
    if (x < 0 || y < 0 || x + width > frame.width || y + height > frame.height) return 'cropped';
    const sx = pixels.width / frame.width;
    const sy = pixels.height / frame.height;
    const faceLight = meanLuminance(pixels, {
        x: (x + width * 0.22) * sx,
        y: (y + height * 0.22) * sy,
        width: width * 0.56 * sx,
        height: height * 0.56 * sy
    });
    if (faceLight < 60 || (faceLight < 86 && meanLuminance(pixels) - faceLight > 55)) return 'dark';
    if (faceLight > 224) return 'bright';
    return 'ok';
}
