package com.yueya.aicreation;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.yueya.aicreation.dto.AiCreationDtos.AtlasRequest;
import com.yueya.aicreation.dto.AiCreationDtos.AtlasResponse;
import com.yueya.aicreation.dto.AiCreationDtos.Branch;
import com.yueya.aicreation.dto.AiCreationDtos.ComposePdfRequest;
import com.yueya.aicreation.dto.AiCreationDtos.ComposePdfResponse;
import com.yueya.aicreation.dto.AiCreationDtos.ExpandRequest;
import com.yueya.aicreation.dto.AiCreationDtos.ExpandResponse;
import com.yueya.aicreation.dto.AiCreationDtos.OidOverlayRequest;
import com.yueya.aicreation.dto.AiCreationDtos.OidOverlayResponse;
import com.yueya.aicreation.dto.AiCreationDtos.OidRegion;
import com.yueya.aicreation.dto.AiCreationDtos.TtsBatchItem;
import com.yueya.aicreation.dto.AiCreationDtos.TtsBatchRequest;
import com.yueya.aicreation.dto.AiCreationDtos.TtsBatchResponse;
import com.yueya.aicreation.dto.AiCreationDtos.TtsRequest;
import com.yueya.aicreation.dto.AiCreationDtos.TtsResponse;
import com.yueya.config.AppProperties;
import com.yueya.aimodel.ModelRegistry;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

import javax.imageio.ImageIO;
import java.awt.Color;
import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyDouble;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.when;

@ExtendWith(MockitoExtension.class)
class AiCreationServiceTest {

    @Mock
    private WorkerAiClient workerAiClient;
    @Mock
    private AiAssetStorage assetStorage;

    private AiCreationService service;

    @BeforeEach
    void setUp() {
        AppProperties props = new AppProperties(
                null,
                new AppProperties.Auth(120),
                new AppProperties.Worker("test-token", "yueya:tasks"),
                null,
                AppProperties.Ai.defaults());
        AiProviderClient provider = new AiProviderClient(props, new ObjectMapper(), org.mockito.Mockito.mock(ModelRegistry.class));
        service = new AiCreationService(provider, workerAiClient, assetStorage, props);
    }

    @Test
    void expandCuratedTopicsProduceSevenValidBranches() {
        List<String> topics = List.of("Animals", "Animal", "Apple", "Tree", "Food", "Colors", "Weather", "School", "Family");
        for (String topic : topics) {
            ExpandResponse res = service.expand(new ExpandRequest(topic, "en", 7, null));
            assertEquals(topic, res.topic());
            assertEquals("thing", res.topicType());
            assertEquals(7, res.branches().size(), "topic=" + topic);
            for (Branch b : res.branches()) {
                assertEquals(4, b.items().size(), "topic=" + topic + " branch=" + b.title());
                assertPlaceholderOnce(b.pattern(), "{topic}");
                assertPlaceholderOnce(b.pattern(), "{word}");
            }
        }
    }

    @Test
    void expandVerbAndUnknownTopics() {
        ExpandResponse verbRes = service.expand(new ExpandRequest("knows", "en", 7, null));
        assertEquals("verb", verbRes.topicType());
        assertEquals("know", verbRes.patternTopic());
        assertEquals(7, verbRes.branches().size());
        for (Branch b : verbRes.branches()) {
            assertPlaceholderOnce(b.pattern(), "{topic}");
            assertPlaceholderOnce(b.pattern(), "{word}");
        }

        ExpandResponse customRes = service.expand(new ExpandRequest("Spaceship", "en", 7, null));
        assertEquals("Spaceship", customRes.topic());
        assertEquals(7, customRes.branches().size());
        for (Branch b : customRes.branches()) {
            assertEquals(4, b.items().size());
            assertPlaceholderOnce(b.pattern(), "{topic}");
            assertPlaceholderOnce(b.pattern(), "{word}");
        }
    }

    @Test
    void generateAtlasHasCreamBackgroundCleanGuttersAndCellArt() throws Exception {
        List<String> labels = List.of("cat", "dog", "sun", "apple", "tree", "cloud", "house", "star");
        AtlasResponse res = service.generateAtlas(new AtlasRequest("Animals", labels, 800, 400, 4, 2, null));

        assertTrue(res.mock());
        assertEquals(800, res.width());
        assertEquals(400, res.height());
        assertTrue(res.imageDataUrl().startsWith("data:image/png;base64,"));

        BufferedImage img = decodeDataUrl(res.imageDataUrl());
        assertEquals(800, img.getWidth());
        assertEquals(400, img.getHeight());

        // 四角和格间分界线必须为纯米白底 #f8f4ea（保证 Yct 投影切分零误差）
        int creamRgb = new Color(0xF8, 0xF4, 0xEA).getRGB();
        assertEquals(creamRgb, img.getRGB(0, 0));
        assertEquals(creamRgb, img.getRGB(799, 399));
        for (int cutX : new int[]{200, 400, 600}) {
            for (int y = 0; y < 400; y++) {
                assertEquals(creamRgb, img.getRGB(cutX, y), "vertical gutter must be clean at x=" + cutX);
            }
        }
        for (int x = 0; x < 800; x++) {
            assertEquals(creamRgb, img.getRGB(x, 200), "horizontal gutter must be clean at y=200");
        }

        // 每格中心区域必须存在明显前景像素（RGB 绝对差之和 > 66）
        for (int row = 0; row < 2; row++) {
            for (int col = 0; col < 4; col++) {
                int fgCount = 0;
                for (int y = row * 200 + 40; y < (row + 1) * 200 - 40; y++) {
                    for (int x = col * 200 + 40; x < (col + 1) * 200 - 40; x++) {
                        int rgb = img.getRGB(x, y);
                        int diff = Math.abs(((rgb >> 16) & 0xFF) - 0xF8)
                                + Math.abs(((rgb >> 8) & 0xFF) - 0xF4)
                                + Math.abs((rgb & 0xFF) - 0xEA);
                        if (diff > 66) {
                            fgCount++;
                        }
                    }
                }
                assertTrue(fgCount > 200, "cell (" + col + "," + row + ") should contain visible illustration");
            }
        }
    }

    @Test
    void renderOidOverlayFallbackIsPureBlackAlphaAndRespectsPriorityOverride() throws Exception {
        when(workerAiClient.renderOidOverlay(any())).thenReturn(null);

        // 内容区 (0..80, 0..80) priority=1 与入口区 (20..60, 20..60) priority=2 重叠
        OidRegion content = new OidRegion(0, 0, 80, 80, 1, 1, false);
        OidRegion entry = new OidRegion(20, 20, 40, 40, 56001, 2, true);
        OidRegion outOfBounds = new OidRegion(100, 100, 30, 30, 2, 1, false);

        OidOverlayResponse combined = service.renderOidOverlay(
                new OidOverlayRequest(120, 120, "600", "2", List.of(entry, content, outOfBounds)));
        OidOverlayResponse entryOnly = service.renderOidOverlay(
                new OidOverlayRequest(120, 120, "600", "2", List.of(entry)));

        BufferedImage imgCombined = decodeDataUrl(combined.imageDataUrl());
        BufferedImage imgEntryOnly = decodeDataUrl(entryOnly.imageDataUrl());

        assertEquals(120, imgCombined.getWidth());
        assertEquals(120, imgCombined.getHeight());

        int blackDots = 0;
        for (int y = 0; y < 120; y++) {
            for (int x = 0; x < 120; x++) {
                int argb = imgCombined.getRGB(x, y);
                assertTrue(argb == 0x00000000 || argb == 0xFF000000,
                        "OID pixel must be transparent or pure black, got 0x" + Integer.toHexString(argb));
                if (argb == 0xFF000000) {
                    blackDots++;
                }
            }
        }
        assertTrue(blackDots > 50, "OID overlay should contain black dots");

        // 重叠区域 (20..60, 20..60) 必须完全等于仅绘制入口码的结果（高优先级先清 alpha 再盖印）
        for (int y = 20; y < 60; y++) {
            for (int x = 20; x < 60; x++) {
                assertEquals(imgEntryOnly.getRGB(x, y), imgCombined.getRGB(x, y),
                        "entry region must overwrite overlapping content region at (" + x + "," + y + ")");
            }
        }
    }

    @Test
    void composePdfFallbackProducesValidSinglePageA4Pdf() {
        when(workerAiClient.composePdf(any(), any(), any())).thenReturn(null);
        when(workerAiClient.renderOidOverlay(any())).thenReturn(null);

        AtlasResponse atlas = service.generateAtlas(new AtlasRequest("Apple", List.of("red", "sweet"), 400, 200, 2, 1, null));
        OidOverlayResponse overlay = service.renderOidOverlay(
                new OidOverlayRequest(200, 280, "600", "2", List.of(new OidRegion(10, 10, 60, 60, 1, 1, false))));

        ComposePdfResponse pdfRes = service.composePdf(
                new ComposePdfRequest(210.0, 297.0, atlas.imageDataUrl(), overlay.imageDataUrl()));

        assertNotNull(pdfRes.pdfBase64());
        byte[] pdfBytes = Base64.getDecoder().decode(pdfRes.pdfBase64());
        String ascii = new String(pdfBytes, StandardCharsets.ISO_8859_1);
        assertTrue(ascii.startsWith("%PDF-1.4\n"));
        assertTrue(ascii.contains("/MediaBox [0 0 595.276 841.890]"));
        assertTrue(ascii.contains("/Filter /DCTDecode"));
        assertTrue(ascii.contains("xref\n0 6\n"));
        assertTrue(ascii.trim().endsWith("%%EOF"));
    }

    @Test
    void ttsSingleAndBatchFallbackReturnPlayableMp3DataUrls() {
        when(workerAiClient.synthesizeTts(anyString(), anyString(), anyDouble())).thenReturn(null);
        when(workerAiClient.synthesizeTtsBatch(any(), anyString(), anyDouble())).thenReturn(null);

        TtsResponse single = service.tts(new TtsRequest("This is an apple.", "Bella", 1.0));
        assertTrue(single.mock());
        assertTrue(single.audioDataUrl().startsWith("data:audio/mpeg;base64,"));
        byte[] singleBytes = Base64.getDecoder().decode(single.audioDataUrl().substring("data:audio/mpeg;base64,".length()));
        assertTrue(singleBytes.length > 100);

        TtsBatchResponse batch = service.ttsBatch(new TtsBatchRequest(
                List.of(new TtsBatchItem("cover", "apple"), new TtsBatchItem("25001", "This is a apple.")),
                "Luna", 1.1));
        assertTrue(batch.mock());
        assertEquals(2, batch.audioMap().size());
        assertTrue(batch.audioMap().get("cover").startsWith("data:audio/mpeg;base64,"));
        assertTrue(batch.audioMap().get("25001").startsWith("data:audio/mpeg;base64,"));
    }

    @Test
    void ttsPrefersWorkerWhenAvailable() {
        String fakeMp3B64 = Base64.getEncoder().encodeToString(new byte[]{(byte) 0xFF, (byte) 0xFB, (byte) 0x90, 0x00});
        when(workerAiClient.synthesizeTts("Hello", "Bella", 1.0))
                .thenReturn(new WorkerAiClient.WorkerTtsResult(fakeMp3B64, false));

        TtsResponse res = service.tts(new TtsRequest("Hello", "kitten:bella", 1.0));

        assertFalse(res.mock());
        assertEquals("data:audio/mpeg;base64," + fakeMp3B64, res.audioDataUrl());
    }

    private static void assertPlaceholderOnce(String pattern, String token) {
        int first = pattern.indexOf(token);
        assertTrue(first >= 0, "missing " + token + " in pattern: " + pattern);
        assertEquals(-1, pattern.indexOf(token, first + token.length()),
                "duplicate " + token + " in pattern: " + pattern);
    }

    private static BufferedImage decodeDataUrl(String dataUrl) throws Exception {
        String b64 = dataUrl.substring(dataUrl.indexOf(',') + 1);
        byte[] bytes = Base64.getDecoder().decode(b64);
        BufferedImage img = ImageIO.read(new ByteArrayInputStream(bytes));
        assertNotNull(img);
        return img;
    }
}
