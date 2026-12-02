package com.yueya.aicreation;

import com.yueya.aicreation.dto.AiCreationDtos.FileSaveResponse;
import com.yueya.common.BizException;
import com.yueya.config.AppProperties;
import com.yueya.storage.OssService;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.api.io.TempDir;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

import java.nio.charset.StandardCharsets;
import java.nio.file.Path;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.verify;

@ExtendWith(MockitoExtension.class)
class AiAssetStorageTest {

    @Mock
    private OssService ossService;

    @TempDir
    Path tempDir;

    private AiAssetStorage createStorage(AppProperties.Oss ossCfg) {
        AppProperties.Ai aiCfg = new AppProperties.Ai(
                true,
                "http://127.0.0.1:8091",
                tempDir.toString(),
                "../yueya-web/public/tts-samples",
                AppProperties.Ai.Llm.defaults(),
                AppProperties.Ai.Image.defaults());
        AppProperties props = new AppProperties(
                null, new AppProperties.Auth(120), null, ossCfg, aiCfg);
        return new AiAssetStorage(ossService, props);
    }

    @Test
    void saveAndReadLocallyWithUserIsolation() {
        AiAssetStorage storage = createStorage(null);
        byte[] jsonBytes = "{\"topic\":\"apple\"}".getBytes(StandardCharsets.UTF_8);

        FileSaveResponse saved = storage.save(101L, "ai-1700000-abc123", "ai-mapping.json", jsonBytes);

        assertEquals("ai-mapping.json", saved.filename());
        assertEquals(jsonBytes.length, saved.size());
        assertArrayEquals(jsonBytes, storage.read(101L, "ai-1700000-abc123", "ai-mapping.json"));
        // 其他用户不可读取
        assertNull(storage.read(202L, "ai-1700000-abc123", "ai-mapping.json"));
        assertNull(storage.read(101L, "ai-1700000-abc123", "ai-bundle.zip"));
    }

    @Test
    void fallsBackToLocalStorageWhenOssFails() {
        AppProperties.Oss configuredOss = new AppProperties.Oss(
                "https://oss-cn-hangzhou.aliyuncs.com", "bucket", "ak", "sk", 900, 350, 3600);
        AiAssetStorage storage = createStorage(configuredOss);
        doThrow(new RuntimeException("network offline"))
                .when(ossService).putObject(anyString(), any(), anyString());

        byte[] pngBytes = new byte[]{1, 2, 3, 4};
        FileSaveResponse saved = storage.save(7L, "proj_1", "ai-cover.png", pngBytes);

        verify(ossService).putObject("users/7/ai-creation/proj_1/ai-cover.png", pngBytes, "image/png");
        assertEquals(4, saved.size());
        assertArrayEquals(pngBytes, storage.read(7L, "proj_1", "ai-cover.png"));
    }

    @Test
    void rejectsPathTraversalAndDisallowedFilenames() {
        AiAssetStorage storage = createStorage(null);
        byte[] data = new byte[]{1, 2};

        assertThrows(BizException.class, () -> storage.save(1L, "../escape", "ai-cover.png", data));
        assertThrows(BizException.class, () -> storage.save(1L, "a/b", "ai-cover.png", data));
        assertThrows(BizException.class, () -> storage.save(1L, "a\\b", "ai-cover.png", data));
        assertThrows(BizException.class, () -> storage.save(1L, "valid-id", "evil.txt", data));
        assertThrows(BizException.class, () -> storage.read(1L, "valid-id", "../ai-cover.png"));
    }
}
