package com.yueya.aicreation;

import com.yueya.aicreation.dto.AiCreationDtos.AtlasRequest;
import com.yueya.aicreation.dto.AiCreationDtos.AtlasResponse;
import com.yueya.aicreation.dto.AiCreationDtos.ComposePdfRequest;
import com.yueya.aicreation.dto.AiCreationDtos.ComposePdfResponse;
import com.yueya.aicreation.dto.AiCreationDtos.ExpandRequest;
import com.yueya.aicreation.dto.AiCreationDtos.ExpandResponse;
import com.yueya.aicreation.dto.AiCreationDtos.FileSaveResponse;
import com.yueya.aicreation.dto.AiCreationDtos.OidOverlayRequest;
import com.yueya.aicreation.dto.AiCreationDtos.OidOverlayResponse;
import com.yueya.aicreation.dto.AiCreationDtos.OidRegion;
import com.yueya.aicreation.dto.AiCreationDtos.TtsBatchItem;
import com.yueya.aicreation.dto.AiCreationDtos.TtsBatchRequest;
import com.yueya.aicreation.dto.AiCreationDtos.TtsBatchResponse;
import com.yueya.aicreation.dto.AiCreationDtos.TtsRequest;
import com.yueya.aicreation.dto.AiCreationDtos.TtsResponse;
import com.yueya.common.BizException;
import com.yueya.config.AppProperties;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Service;

import javax.imageio.IIOImage;
import javax.imageio.ImageIO;
import javax.imageio.ImageWriteParam;
import javax.imageio.ImageWriter;
import javax.imageio.stream.MemoryCacheImageOutputStream;
import java.awt.Color;
import java.awt.Graphics2D;
import java.awt.RenderingHints;
import java.awt.image.BufferedImage;
import java.awt.image.DataBufferByte;
import java.awt.image.IndexColorModel;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Comparator;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

@Slf4j
@Service
@RequiredArgsConstructor
public class AiCreationService {

    private static final List<String> KNOWN_VOICES = List.of(
            "Bella", "Luna", "Rosie", "Kiki", "Jasper", "Bruno", "Hugo", "Leo"
    );

    /** 2 色索引调色板：索引 0 为全透明，索引 1 为纯黑不透明 (0,0,0,255)。 */
    private static final IndexColorModel OID_COLOR_MODEL = new IndexColorModel(
            8,
            2,
            new byte[]{0, 0},
            new byte[]{0, 0},
            new byte[]{0, 0},
            new byte[]{0, (byte) 255}
    );

    /** 内置合规静默 MP3 帧（MPEG-1 Layer 3, 128kbps, 44.1kHz, Mono, 12 帧约 313ms）。 */
    private static final byte[] FALLBACK_SILENT_MP3 = buildMinimalSilentMp3();

    private final AiProviderClient aiProviderClient;
    private final WorkerAiClient workerAiClient;
    private final AiAssetStorage assetStorage;
    private final AppProperties props;

    private final Map<String, byte[]> sampleMp3Cache = new ConcurrentHashMap<>();

    public ExpandResponse expand(ExpandRequest req) {
        int branchCount = req.branchCount() != null && req.branchCount() > 0 ? req.branchCount() : 7;
        return aiProviderClient.expandTopic(req.topic(), req.language(), branchCount, req.modelConfigId());
    }

    public AtlasResponse generateAtlas(AtlasRequest req) {
        int cols = (req.cols() != null && req.cols() > 0) ? Math.min(req.cols(), 12) : 4;
        int rows = (req.rows() != null && req.rows() > 0)
                ? Math.min(req.rows(), 24)
                : Math.max(1, (int) Math.ceil(req.labels().size() / (double) cols));

        double ratio = (double) cols / rows;
        int defaultW = ratio >= 1.0 ? 1024 : Math.max(96, (int) (2 * Math.round(1024.0 * ratio / 2.0)));
        int defaultH = ratio >= 1.0 ? (int) (2 * Math.round(1024.0 / ratio / 2.0)) : 1024;

        int width = clamp((req.width() != null && req.width() > 0) ? req.width() : defaultW, 64, 4096);
        int height = clamp((req.height() != null && req.height() > 0) ? req.height() : defaultH, 64, 4096);

        return aiProviderClient.generateAtlas(req.topic(), req.labels(), width, height, cols, rows, req.modelConfigId());
    }

    public OidOverlayResponse renderOidOverlay(OidOverlayRequest req) {
        WorkerAiClient.WorkerOidResult workerRes = workerAiClient.renderOidOverlay(req);
        if (workerRes != null) {
            return new OidOverlayResponse(
                    ensurePngDataUrl(workerRes.imageBase64()),
                    workerRes.width(),
                    workerRes.height());
        }
        if (!mockFallbackEnabled()) {
            throw new BizException(503, "Worker OID 叠层服务不可用");
        }
        return renderOidOverlayLocally(req.width(), req.height(), req.dpi(), req.dotSize(), req.regions());
    }

    public ComposePdfResponse composePdf(ComposePdfRequest req) {
        String imageBase64 = stripDataUrlPrefix(req.imageDataUrl());
        String overlayBase64 = stripDataUrlPrefix(req.overlayDataUrl());

        String workerPdf = workerAiClient.composePdf(req, imageBase64, overlayBase64);
        if (workerPdf != null) {
            return new ComposePdfResponse(workerPdf);
        }
        if (!mockFallbackEnabled()) {
            throw new BizException(503, "Worker PDF 合成服务不可用");
        }
        String localPdf = composeSinglePagePdfLocally(
                req.pageWidthMm(), req.pageHeightMm(), imageBase64, overlayBase64);
        return new ComposePdfResponse(localPdf);
    }

    public TtsResponse tts(TtsRequest req) {
        String text = req.text().trim();
        String voice = normalizeVoice(req.voice());
        double speed = clampSpeed(req.speed());

        WorkerAiClient.WorkerTtsResult workerRes = workerAiClient.synthesizeTts(text, voice, speed);
        if (workerRes != null) {
            return new TtsResponse(ensureMp3DataUrl(workerRes.audioBase64()), workerRes.mock());
        }
        if (!mockFallbackEnabled()) {
            throw new BizException(503, "Worker TTS 语音服务不可用");
        }
        return new TtsResponse(fallbackMp3DataUrl(voice), true);
    }

    public TtsBatchResponse ttsBatch(TtsBatchRequest req) {
        String voice = normalizeVoice(req.voice());
        double speed = clampSpeed(req.speed());

        WorkerAiClient.WorkerTtsBatchResult workerRes = workerAiClient.synthesizeTtsBatch(req.items(), voice, speed);
        if (workerRes != null) {
            Map<String, String> map = new LinkedHashMap<>();
            String fallbackUrl = null;
            for (TtsBatchItem item : req.items()) {
                String raw = workerRes.audioMap().get(item.key());
                if (raw != null && !raw.isBlank()) {
                    map.put(item.key(), ensureMp3DataUrl(raw));
                } else if (mockFallbackEnabled()) {
                    if (fallbackUrl == null) {
                        fallbackUrl = fallbackMp3DataUrl(voice);
                    }
                    map.put(item.key(), fallbackUrl);
                }
            }
            return new TtsBatchResponse(map, workerRes.mock());
        }
        if (!mockFallbackEnabled()) {
            throw new BizException(503, "Worker 批量 TTS 服务不可用");
        }

        String fallbackUrl = fallbackMp3DataUrl(voice);
        Map<String, String> map = new LinkedHashMap<>();
        for (TtsBatchItem item : req.items()) {
            map.put(item.key(), fallbackUrl);
        }
        return new TtsBatchResponse(map, true);
    }

    public FileSaveResponse saveProjectFile(Long userId, String projectId, String filename, byte[] body) {
        return assetStorage.save(userId, projectId, filename, body);
    }

    public byte[] readProjectFile(Long userId, String projectId, String filename) {
        return assetStorage.read(userId, projectId, filename);
    }

    public String projectFileContentType(String filename) {
        return assetStorage.contentTypeFor(filename);
    }

    /**
     * 纯 Java 确定性 OID 透明黑点 PNG 合成：
     * 按 priority 升序处理，每个区域先清矩形 alpha 再铺设对应 oidNumber 的纯黑点阵，确保高优先级入口区覆盖交叠内容区。
     */
    OidOverlayResponse renderOidOverlayLocally(int width, int height, String dpi, String dotSize,
                                               List<OidRegion> regions) {
        BufferedImage img = new BufferedImage(width, height, BufferedImage.TYPE_BYTE_INDEXED, OID_COLOR_MODEL);
        byte[] pixels = ((DataBufferByte) img.getRaster().getDataBuffer()).getData();

        int dotPx = parseDotSize(dotSize);
        int subCell = Math.max(dotPx * 3, 6);
        int tilePitch = subCell * 4;

        List<OidRegion> sorted = new ArrayList<>(regions);
        sorted.sort(Comparator.comparingInt(AiCreationService::effectivePriority));

        for (OidRegion region : sorted) {
            int x0 = Math.max(0, region.x());
            int y0 = Math.max(0, region.y());
            int x1 = Math.min(width, region.x() + region.w());
            int y1 = Math.min(height, region.y() + region.h());
            if (x0 >= x1 || y0 >= y1) {
                continue;
            }

            // 1. 清除该矩形已有 alpha，避免交叠区残留低优先级码点
            for (int y = y0; y < y1; y++) {
                int rowOffset = y * width;
                for (int x = x0; x < x1; x++) {
                    pixels[rowOffset + x] = 0;
                }
            }

            // 2. 构建该 oidNumber 对应的 4x4 微点阵瓦片并按整页坐标相位铺满矩形
            byte[] tile = buildOidTile(region.oidNumber(), dotPx, subCell, tilePitch);
            for (int y = y0; y < y1; y++) {
                int tileRow = (y % tilePitch) * tilePitch;
                int rowOffset = y * width;
                for (int x = x0; x < x1; x++) {
                    if (tile[tileRow + (x % tilePitch)] != 0) {
                        pixels[rowOffset + x] = 1;
                    }
                }
            }
        }

        try (ByteArrayOutputStream baos = new ByteArrayOutputStream()) {
            ImageIO.write(img, "png", baos);
            String dataUrl = "data:image/png;base64," + Base64.getEncoder().encodeToString(baos.toByteArray());
            return new OidOverlayResponse(dataUrl, width, height);
        } catch (IOException e) {
            throw new BizException(500, "生成本地 OID 点阵 PNG 失败: " + e.getMessage());
        }
    }

    private byte[] buildOidTile(int oidNumber, int dotPx, int subCell, int tilePitch) {
        byte[] tile = new byte[tilePitch * tilePitch];
        int code = (oidNumber * 0x9E3779B1) ^ (oidNumber << 7) ^ oidNumber;
        int center = Math.max(1, (subCell - dotPx) / 2);

        for (int row = 0; row < 4; row++) {
            for (int col = 0; col < 4; col++) {
                int dx;
                int dy;
                if (row == 0 && col == 0) {
                    // 同步定位点
                    dx = Math.min(subCell - dotPx, center + 1);
                    dy = center;
                } else {
                    int idx = row * 4 + col - 1;
                    int bits = (code >>> ((idx * 2) % 30)) & 0x3;
                    int shift = Math.max(1, subCell / 5);
                    dx = switch (bits) {
                        case 0 -> Math.max(0, center - shift);
                        case 1 -> Math.min(subCell - dotPx, center + shift);
                        default -> center;
                    };
                    dy = switch (bits) {
                        case 2 -> Math.max(0, center - shift);
                        case 3 -> Math.min(subCell - dotPx, center + shift);
                        default -> center;
                    };
                }
                int baseX = col * subCell + dx;
                int baseY = row * subCell + dy;
                for (int py = 0; py < dotPx && baseY + py < tilePitch; py++) {
                    int rowOff = (baseY + py) * tilePitch;
                    for (int px = 0; px < dotPx && baseX + px < tilePitch; px++) {
                        tile[rowOff + baseX + px] = 1;
                    }
                }
            }
        }
        return tile;
    }

    /**
     * 零依赖纯 Java 单页 PDF 1.4 合成：
     * 按 MediaBox (pageWidthMm, pageHeightMm) * 72 / 25.4 pt，将原图居中嵌入 8mm 边距并叠加可选透明点层。
     */
    String composeSinglePagePdfLocally(double pageWidthMm, double pageHeightMm,
                                       String imageBase64, String overlayBase64) {
        BufferedImage baseImg = decodeImage(imageBase64, "原图");
        BufferedImage overlayImg = (overlayBase64 != null && !overlayBase64.isBlank())
                ? decodeImage(overlayBase64, "点阵叠层")
                : null;

        double renderDpi = 200.0;
        int canvasW = Math.max(120, (int) Math.round(pageWidthMm * renderDpi / 25.4));
        int canvasH = Math.max(120, (int) Math.round(pageHeightMm * renderDpi / 25.4));
        int maxSide = Math.max(canvasW, canvasH);
        if (maxSide > 2500) {
            double shrink = 2500.0 / maxSide;
            canvasW = Math.max(120, (int) Math.round(canvasW * shrink));
            canvasH = Math.max(120, (int) Math.round(canvasH * shrink));
        }

        BufferedImage page = new BufferedImage(canvasW, canvasH, BufferedImage.TYPE_INT_RGB);
        Graphics2D g = page.createGraphics();
        try {
            g.setColor(Color.WHITE);
            g.fillRect(0, 0, canvasW, canvasH);
            g.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BICUBIC);
            g.setRenderingHint(RenderingHints.KEY_RENDERING, RenderingHints.VALUE_RENDER_QUALITY);

            // 8mm 页边距居中 contain 绘制原图
            double marginX = 8.0 / pageWidthMm * canvasW;
            double marginY = 8.0 / pageHeightMm * canvasH;
            double availW = Math.max(1.0, canvasW - 2.0 * marginX);
            double availH = Math.max(1.0, canvasH - 2.0 * marginY);
            double scale = Math.min(availW / baseImg.getWidth(), availH / baseImg.getHeight());
            int drawW = Math.max(1, (int) Math.round(baseImg.getWidth() * scale));
            int drawH = Math.max(1, (int) Math.round(baseImg.getHeight() * scale));
            int offX = (canvasW - drawW) / 2;
            int offY = (canvasH - drawH) / 2;
            g.drawImage(baseImg, offX, offY, drawW, drawH, null);

            if (overlayImg != null) {
                g.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_NEAREST_NEIGHBOR);
                g.drawImage(overlayImg, 0, 0, canvasW, canvasH, null);
            }
        } finally {
            g.dispose();
        }

        byte[] jpegBytes = encodeJpeg(page, 0.92f);
        double pageWPt = pageWidthMm * 72.0 / 25.4;
        double pageHPt = pageHeightMm * 72.0 / 25.4;
        byte[] pdfBytes = buildSingleImagePdf(jpegBytes, canvasW, canvasH, pageWPt, pageHPt);
        return Base64.getEncoder().encodeToString(pdfBytes);
    }

    private BufferedImage decodeImage(String base64, String label) {
        try {
            byte[] raw = Base64.getDecoder().decode(base64.replaceAll("\\s+", ""));
            BufferedImage img = ImageIO.read(new ByteArrayInputStream(raw));
            if (img == null) {
                throw new BizException(400, label + "图片无法解码");
            }
            return img;
        } catch (IllegalArgumentException | IOException e) {
            throw new BizException(400, label + "图片数据非法: " + e.getMessage());
        }
    }

    private byte[] encodeJpeg(BufferedImage image, float quality) {
        try (ByteArrayOutputStream baos = new ByteArrayOutputStream()) {
            Iterator<ImageWriter> writers = ImageIO.getImageWritersByFormatName("jpeg");
            if (!writers.hasNext()) {
                ImageIO.write(image, "jpg", baos);
                return baos.toByteArray();
            }
            ImageWriter writer = writers.next();
            try (MemoryCacheImageOutputStream ios = new MemoryCacheImageOutputStream(baos)) {
                writer.setOutput(ios);
                ImageWriteParam param = writer.getDefaultWriteParam();
                if (param.canWriteCompressed()) {
                    param.setCompressionMode(ImageWriteParam.MODE_EXPLICIT);
                    param.setCompressionQuality(quality);
                }
                writer.write(null, new IIOImage(image, null, null), param);
            } finally {
                writer.dispose();
            }
            return baos.toByteArray();
        } catch (IOException e) {
            throw new BizException(500, "PDF 页面 JPEG 编码失败: " + e.getMessage());
        }
    }

    private byte[] buildSingleImagePdf(byte[] jpegBytes, int imgW, int imgH, double pageWPt, double pageHPt) {
        try (ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            String wStr = String.format(Locale.ROOT, "%.3f", pageWPt);
            String hStr = String.format(Locale.ROOT, "%.3f", pageHPt);
            byte[] contentStream = ("q " + wStr + " 0 0 " + hStr + " 0 0 cm /Im0 Do Q\n")
                    .getBytes(StandardCharsets.US_ASCII);

            // Header + 二进制标识注释
            out.write("%PDF-1.4\n".getBytes(StandardCharsets.US_ASCII));
            out.write(new byte[]{'%', (byte) 0xE2, (byte) 0xE3, (byte) 0xCF, (byte) 0xD3, '\n'});

            int[] offsets = new int[6];

            offsets[1] = out.size();
            writeAscii(out, "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

            offsets[2] = out.size();
            writeAscii(out, "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");

            offsets[3] = out.size();
            writeAscii(out, "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + wStr + " " + hStr
                    + "] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n");

            offsets[4] = out.size();
            writeAscii(out, "4 0 obj\n<< /Type /XObject /Subtype /Image /Width " + imgW + " /Height " + imgH
                    + " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length "
                    + jpegBytes.length + " >>\nstream\n");
            out.write(jpegBytes);
            writeAscii(out, "\nendstream\nendobj\n");

            offsets[5] = out.size();
            writeAscii(out, "5 0 obj\n<< /Length " + contentStream.length + " >>\nstream\n");
            out.write(contentStream);
            writeAscii(out, "endstream\nendobj\n");

            int xrefOffset = out.size();
            writeAscii(out, "xref\n0 6\n");
            writeAscii(out, "0000000000 65535 f \r\n");
            for (int i = 1; i <= 5; i++) {
                writeAscii(out, String.format(Locale.ROOT, "%010d 00000 n \r\n", offsets[i]));
            }
            writeAscii(out, "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + xrefOffset + "\n%%EOF\n");
            return out.toByteArray();
        } catch (IOException e) {
            throw new BizException(500, "合成 PDF 字节流失败: " + e.getMessage());
        }
    }

    private String fallbackMp3DataUrl(String voice) {
        byte[] bytes = sampleMp3Cache.computeIfAbsent(voice, this::loadSampleMp3Bytes);
        return "data:audio/mpeg;base64," + Base64.getEncoder().encodeToString(bytes);
    }

    private byte[] loadSampleMp3Bytes(String voice) {
        String filename = voice + ".mp3";
        List<Path> candidates = new ArrayList<>();
        if (props.ai() != null && props.ai().ttsSamplesDir() != null && !props.ai().ttsSamplesDir().isBlank()) {
            candidates.add(Path.of(props.ai().ttsSamplesDir(), filename));
        }
        candidates.add(Path.of("yueya-web", "public", "tts-samples", filename));
        candidates.add(Path.of("..", "yueya-web", "public", "tts-samples", filename));

        for (Path p : candidates) {
            try {
                Path normalized = p.toAbsolutePath().normalize();
                if (Files.isRegularFile(normalized)) {
                    byte[] data = Files.readAllBytes(normalized);
                    if (data.length > 0) {
                        return data;
                    }
                }
            } catch (IOException e) {
                log.debug("读取本地音色样例失败 path={}: {}", p, e.getMessage());
            }
        }
        return FALLBACK_SILENT_MP3;
    }

    private static byte[] buildMinimalSilentMp3() {
        // MPEG-1 Layer 3, 128 kbps, 44.1 kHz, Mono -> 每帧 417 字节，共 12 帧
        int frameLen = 417;
        int frames = 12;
        byte[] out = new byte[frameLen * frames];
        for (int i = 0; i < frames; i++) {
            int off = i * frameLen;
            out[off] = (byte) 0xFF;
            out[off + 1] = (byte) 0xFB;
            out[off + 2] = (byte) 0x90;
            out[off + 3] = (byte) 0xC4;
        }
        return out;
    }

    private static int effectivePriority(OidRegion r) {
        if (r.priority() != null) {
            return r.priority();
        }
        return Boolean.TRUE.equals(r.entry()) ? 2 : 1;
    }

    private static int parseDotSize(String dotSize) {
        if (dotSize == null || dotSize.isBlank()) {
            return 2;
        }
        try {
            int parsed = Integer.parseInt(dotSize.trim().replaceAll("[^0-9]", ""));
            return clamp(parsed, 1, 3);
        } catch (NumberFormatException e) {
            return 2;
        }
    }

    private static String normalizeVoice(String voice) {
        if (voice == null || voice.isBlank()) {
            return "Bella";
        }
        String cleaned = voice.trim();
        if (cleaned.toLowerCase(Locale.ROOT).startsWith("kitten:")) {
            cleaned = cleaned.substring("kitten:".length()).trim();
        }
        for (String known : KNOWN_VOICES) {
            if (known.equalsIgnoreCase(cleaned)) {
                return known;
            }
        }
        return "Bella";
    }

    private static double clampSpeed(Double speed) {
        if (speed == null || Double.isNaN(speed) || Double.isInfinite(speed)) {
            return 1.0;
        }
        return Math.max(0.5, Math.min(1.5, speed));
    }

    private static String stripDataUrlPrefix(String input) {
        if (input == null || input.isBlank()) {
            return null;
        }
        String trimmed = input.trim();
        int comma = trimmed.indexOf(',');
        if (trimmed.startsWith("data:") && comma >= 0) {
            return trimmed.substring(comma + 1);
        }
        return trimmed;
    }

    private static String ensurePngDataUrl(String base64OrDataUrl) {
        return base64OrDataUrl.startsWith("data:") ? base64OrDataUrl : "data:image/png;base64," + base64OrDataUrl;
    }

    private static String ensureMp3DataUrl(String base64OrDataUrl) {
        return base64OrDataUrl.startsWith("data:") ? base64OrDataUrl : "data:audio/mpeg;base64," + base64OrDataUrl;
    }

    private static void writeAscii(ByteArrayOutputStream out, String text) throws IOException {
        out.write(text.getBytes(StandardCharsets.US_ASCII));
    }

    private static int clamp(int value, int min, int max) {
        return Math.max(min, Math.min(max, value));
    }

    private boolean mockFallbackEnabled() {
        return props.ai() == null || props.ai().mockFallback();
    }
}
