package com.yueya.aicreation;

import com.fasterxml.jackson.databind.JsonNode;
import com.yueya.aicreation.dto.AiCreationDtos.ComposePdfRequest;
import com.yueya.aicreation.dto.AiCreationDtos.OidOverlayRequest;
import com.yueya.aicreation.dto.AiCreationDtos.TtsBatchItem;
import com.yueya.config.AppProperties;
import lombok.extern.slf4j.Slf4j;
import org.springframework.http.MediaType;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Python Worker 内部 HTTP 桥接客户端（默认 http://127.0.0.1:8091，带 X-Worker-Token）。
 * 当 Worker 不可达或返回异常时返回 null，由上层按 mock-fallback 配置决定本地兜底或报错。
 */
@Slf4j
@Component
public class WorkerAiClient {

    private final AppProperties props;
    private final RestClient restClient;

    public WorkerAiClient(AppProperties props) {
        this.props = props;
        SimpleClientHttpRequestFactory factory = new SimpleClientHttpRequestFactory();
        factory.setConnectTimeout((int) Duration.ofSeconds(3).toMillis());
        factory.setReadTimeout((int) Duration.ofSeconds(60).toMillis());
        this.restClient = RestClient.builder().requestFactory(factory).build();
    }

    public record WorkerOidResult(String imageBase64, int width, int height) {
    }

    public record WorkerTtsResult(String audioBase64, boolean mock) {
    }

    public record WorkerTtsBatchResult(Map<String, String> audioMap, boolean mock) {
    }

    /** 调 Worker POST /internal/ai/oid-overlay，失败返回 null。 */
    public WorkerOidResult renderOidOverlay(OidOverlayRequest req) {
        String baseUrl = workerBaseUrl();
        if (baseUrl == null) {
            return null;
        }
        try {
            Map<String, Object> payload = new LinkedHashMap<>();
            payload.put("width", req.width());
            payload.put("height", req.height());
            payload.put("dpi", req.dpi() != null && !req.dpi().isBlank() ? req.dpi() : "600");
            payload.put("dotSize", req.dotSize() != null && !req.dotSize().isBlank() ? req.dotSize() : "2");
            payload.put("regions", req.regions());

            JsonNode res = postJson(baseUrl + "/internal/ai/oid-overlay", payload);
            if (res == null || res.path("imageBase64").asText("").isBlank()) {
                return null;
            }
            return new WorkerOidResult(
                    res.path("imageBase64").asText(),
                    res.path("width").asInt(req.width()),
                    res.path("height").asInt(req.height()));
        } catch (Exception e) {
            log.warn("调用 Worker OID 叠层失败，将尝试兜底: {}", e.getMessage());
            return null;
        }
    }

    /** 调 Worker POST /internal/ai/compose-pdf，失败返回 null。 */
    public String composePdf(ComposePdfRequest req, String imageBase64, String overlayBase64) {
        String baseUrl = workerBaseUrl();
        if (baseUrl == null) {
            return null;
        }
        try {
            Map<String, Object> payload = new LinkedHashMap<>();
            payload.put("pageWidthMm", req.pageWidthMm());
            payload.put("pageHeightMm", req.pageHeightMm());
            payload.put("imageBase64", imageBase64);
            if (overlayBase64 != null && !overlayBase64.isBlank()) {
                payload.put("overlayBase64", overlayBase64);
            }

            JsonNode res = postJson(baseUrl + "/internal/ai/compose-pdf", payload);
            if (res == null || res.path("pdfBase64").asText("").isBlank()) {
                return null;
            }
            return res.path("pdfBase64").asText();
        } catch (Exception e) {
            log.warn("调用 Worker 合成 PDF 失败，将尝试兜底: {}", e.getMessage());
            return null;
        }
    }

    /** 调 Worker POST /internal/ai/tts，失败返回 null。 */
    public WorkerTtsResult synthesizeTts(String text, String voice, double speed) {
        String baseUrl = workerBaseUrl();
        if (baseUrl == null) {
            return null;
        }
        try {
            Map<String, Object> payload = Map.of(
                    "text", text,
                    "voice", voice,
                    "speed", speed);
            JsonNode res = postJson(baseUrl + "/internal/ai/tts", payload);
            if (res == null || res.path("audioBase64").asText("").isBlank()) {
                return null;
            }
            return new WorkerTtsResult(res.path("audioBase64").asText(), res.path("mock").asBoolean(false));
        } catch (Exception e) {
            log.warn("调用 Worker 单句 TTS 失败，将尝试兜底: {}", e.getMessage());
            return null;
        }
    }

    /** 调 Worker POST /internal/ai/tts/batch，失败返回 null。 */
    public WorkerTtsBatchResult synthesizeTtsBatch(List<TtsBatchItem> items, String voice, double speed) {
        String baseUrl = workerBaseUrl();
        if (baseUrl == null) {
            return null;
        }
        try {
            Map<String, Object> payload = new LinkedHashMap<>();
            payload.put("items", items);
            payload.put("voice", voice);
            payload.put("speed", speed);

            JsonNode res = postJson(baseUrl + "/internal/ai/tts/batch", payload);
            if (res == null || !res.path("audioMap").isObject()) {
                return null;
            }
            Map<String, String> out = new LinkedHashMap<>();
            res.path("audioMap").fields().forEachRemaining(entry -> {
                String val = entry.getValue().asText("");
                if (!val.isBlank()) {
                    out.put(entry.getKey(), val);
                }
            });
            if (out.isEmpty()) {
                return null;
            }
            return new WorkerTtsBatchResult(out, res.path("mock").asBoolean(false));
        } catch (Exception e) {
            log.warn("调用 Worker 批量 TTS 失败，将尝试兜底: {}", e.getMessage());
            return null;
        }
    }

    private JsonNode postJson(String url, Object body) {
        RestClient.RequestBodySpec spec = restClient.post()
                .uri(url)
                .contentType(MediaType.APPLICATION_JSON);
        if (props.worker() != null && props.worker().token() != null && !props.worker().token().isBlank()) {
            spec = spec.header("X-Worker-Token", props.worker().token());
        }
        return spec.body(body).retrieve().body(JsonNode.class);
    }

    private String workerBaseUrl() {
        if (props.ai() == null || props.ai().workerHttpUrl() == null || props.ai().workerHttpUrl().isBlank()) {
            return null;
        }
        return props.ai().workerHttpUrl().replaceAll("/+$", "");
    }
}
