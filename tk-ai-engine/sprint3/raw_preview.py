"""RAW (NEF) dosyasının içine gömülü en büyük JPEG önizlemeyi çıkarır. Usage: raw_preview.py <girdi> <çıktı.jpg>"""
import io, sys
from PIL import Image
Image.MAX_IMAGE_PIXELS = None
data = open(sys.argv[1], 'rb').read()
best, pos = None, 0
while True:
    i = data.find(b'\xff\xd8\xff', pos)
    if i < 0:
        break
    pos = i + 3
    try:
        im = Image.open(io.BytesIO(data[i:]))
        if im.format == 'JPEG' and (best is None or im.width * im.height > best[1]):
            im.load()
            best = (i, im.width * im.height)
    except Exception:
        pass
if best is None:
    sys.exit('gömülü JPEG yok')
im = Image.open(io.BytesIO(data[best[0]:]))
im.draft('RGB', (2400, 2400))
im = im.convert('RGB')


def tiff_orientation(buf):
    # NEF bir TIFF'tir: IFD0'daki 0x0112 (Orientation) etiketini doğrudan oku
    import struct
    e = {b'II': '<', b'MM': '>'}.get(bytes(buf[:2]))
    if not e:
        return 1
    try:
        off = struct.unpack_from(e + 'I', buf, 4)[0]
        for k in range(struct.unpack_from(e + 'H', buf, off)[0]):
            entry = off + 2 + 12 * k
            if struct.unpack_from(e + 'H', buf, entry)[0] == 0x0112:
                return struct.unpack_from(e + 'H', buf, entry + 8)[0]
    except struct.error:
        pass
    return 1


orient = tiff_orientation(data)
op = {2: 0, 3: 3, 4: 1, 5: 5, 6: 4, 7: 6, 8: 2}.get(orient)
if op is not None:
    im = im.transpose(op)
im.thumbnail((2400, 2400))
im.save(sys.argv[2], 'JPEG', quality=88)
