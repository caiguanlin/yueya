package com.yueya.aicreation;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import com.yueya.aimodel.ModelConfig;
import com.yueya.aimodel.ModelRegistry;
import com.yueya.aicreation.dto.AiCreationDtos.AtlasResponse;
import com.yueya.common.BizException;
import com.yueya.config.AppProperties;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import javax.imageio.ImageIO;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.util.Base64;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class ModelProtocolTest {
    private final ObjectMapper json = new ObjectMapper();
    private final ModelRegistry registry = mock(ModelRegistry.class);
    private final AiProviderClient client = new AiProviderClient(
            new AppProperties(null, null, null, null), json, registry);
    private HttpServer server;
    private JsonNode request;
    private String authorization;

    @BeforeEach
    void start() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.start();
    }

    @AfterEach
    void stop() { server.stop(0); }

    private void provider(ModelConfig.Protocol protocol, int status, Object response) {
        String base = "http://127.0.0.1:" + server.getAddress().getPort() + "/v1";
        when(registry.resolve(ModelConfig.Capability.IMAGE, "chosen")).thenReturn(
                new ModelConfig.Connection(base, "test-key", "chosen-model", protocol));
        server.createContext("/v1/images/generations", exchange -> {
            try (exchange) {
                request = json.readTree(exchange.getRequestBody());
                authorization = exchange.getRequestHeaders().getFirst("Authorization");
                byte[] bytes = json.writeValueAsBytes(response);
                exchange.getResponseHeaders().add("Content-Type", "application/json");
                exchange.sendResponseHeaders(status, bytes.length);
                exchange.getResponseBody().write(bytes);
            }
        });
    }

    private AtlasResponse generate() {
        return client.generateAtlas("Garden", List.of("tree", "flower"), 1024, 512, 2, 1, "chosen");
    }

    @Test
    void openAiUsesActualDecodedDimensions() throws IOException {
        var bytes = new ByteArrayOutputStream();
        ImageIO.write(new BufferedImage(80, 40, BufferedImage.TYPE_INT_RGB), "png", bytes);
        provider(ModelConfig.Protocol.OPENAI, 200,
                Map.of("data", List.of(Map.of("b64_json", Base64.getEncoder().encodeToString(bytes.toByteArray())))));
        var result = generate();
        assertFalse(result.mock());
        assertEquals(80, result.width());
        assertEquals(40, result.height());
        assertEquals("1024x512", request.get("size").asText());
        assertEquals("b64_json", request.get("response_format").asText());
        assertEquals("chosen-model", request.get("model").asText());
        assertEquals("Bearer test-key", authorization);
    }

    @Test
    void siliconFlowUsesTextToImageAndDownloadsReturnedUrl() throws IOException {
        String url = "https://example.test/signed.png";
        provider(ModelConfig.Protocol.SILICONFLOW, 200, Map.of("images", List.of(Map.of("url", url))));
        var atlas = new AtlasResponse("data:image/png;base64,test", 1024, 1024, false);
        try (var images = mockStatic(AtlasImage.class)) {
            images.when(() -> AtlasImage.download(url)).thenReturn(atlas);
            assertEquals(atlas, generate());
        }
        assertEquals("1024x1024", request.get("image_size").asText());
        assertEquals(20, request.get("num_inference_steps").asInt());
        assertEquals(7.5, request.get("guidance_scale").asDouble());
        assertFalse(request.has("image"));
        assertFalse(request.has("response_format"));
    }

    @Test
    void explicitFailureIsVisibleWithoutExposingUpstreamBody() {
        provider(ModelConfig.Protocol.OPENAI, 429, Map.of("error", "private-upstream-content"));
        var ex = assertThrows(BizException.class, this::generate);
        assertEquals(502, ex.getCode());
        assertTrue(ex.getMessage().contains("429"));
        assertFalse(ex.getMessage().contains("private-upstream-content"));
    }
}
