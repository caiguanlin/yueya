package com.yueya.aicreation;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.yueya.aicreation.dto.AiCreationDtos.AtlasResponse;
import com.yueya.aicreation.dto.AiCreationDtos.Branch;
import com.yueya.aicreation.dto.AiCreationDtos.ExpandResponse;
import com.yueya.common.BizException;
import com.yueya.aimodel.ModelRegistry;
import com.yueya.aimodel.ModelConfig.Connection;
import com.yueya.aimodel.ModelConfig.Capability;
import com.yueya.aimodel.ModelConfig.Protocol;
import org.springframework.web.client.RestClientResponseException;
import org.springframework.web.client.ResourceAccessException;
import com.yueya.config.AppProperties;
import lombok.extern.slf4j.Slf4j;
import org.springframework.http.MediaType;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

import javax.imageio.ImageIO;
import java.awt.BasicStroke;
import java.awt.Color;
import java.awt.Graphics2D;
import java.awt.Polygon;
import java.awt.RenderingHints;
import java.awt.geom.Arc2D;
import java.awt.geom.CubicCurve2D;
import java.awt.geom.Ellipse2D;
import java.awt.geom.Path2D;
import java.awt.geom.RoundRectangle2D;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.URI;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * AI 能力客户端：支持 OpenAI 兼容 LLM 主题拓展与生图接口，未配置密钥或调用失败且开启 mock-fallback 时
 * 自动使用高质量确定性本地拓展词表与手绘风无字插画图集渲染器。
 */
@Slf4j
@Component
public class AiProviderClient {

    private static final Color CREAM_BG = new Color(0xF8, 0xF4, 0xEA);
    private static final Color INK_COLOR = new Color(0x3B, 0x36, 0x30);
    private static final Color[] PASTEL_PALETTE = {
            new Color(0xE8, 0x7A, 0x64), // 暖珊瑚
            new Color(0xF2, 0xB8, 0x4B), // 暖向日葵黄
            new Color(0x7E, 0xB7, 0x7F), // 柔和草绿
            new Color(0x6D, 0xA8, 0xD6), // 天空蓝
            new Color(0xB9, 0x8F, 0xD6), // 薰衣草紫
            new Color(0xF0, 0x95, 0xA8), // 蜜桃粉
            new Color(0x68, 0xBA, 0xB3), // 薄荷青
            new Color(0xD9, 0x9B, 0x66)  // 焦糖棕
    };

    private static final Map<String, String> VERB_BASE_FORMS = Map.ofEntries(
            Map.entry("knows", "know"), Map.entry("know", "know"), Map.entry("knew", "know"),
            Map.entry("runs", "run"), Map.entry("run", "run"), Map.entry("ran", "run"), Map.entry("running", "run"),
            Map.entry("jumps", "jump"), Map.entry("jump", "jump"), Map.entry("jumping", "jump"),
            Map.entry("eats", "eat"), Map.entry("eat", "eat"), Map.entry("ate", "eat"), Map.entry("eating", "eat"),
            Map.entry("plays", "play"), Map.entry("play", "play"), Map.entry("playing", "play"),
            Map.entry("swims", "swim"), Map.entry("swim", "swim"), Map.entry("swam", "swim"), Map.entry("swimming", "swim"),
            Map.entry("reads", "read"), Map.entry("read", "read"), Map.entry("reading", "read"),
            Map.entry("sings", "sing"), Map.entry("sing", "sing"), Map.entry("sang", "sing"), Map.entry("singing", "sing"),
            Map.entry("flies", "fly"), Map.entry("fly", "fly"), Map.entry("flew", "fly"), Map.entry("flying", "fly"),
            Map.entry("draws", "draw"), Map.entry("draw", "draw"), Map.entry("drew", "draw"), Map.entry("drawing", "draw"),
            Map.entry("walks", "walk"), Map.entry("walk", "walk"), Map.entry("walking", "walk"),
            Map.entry("dances", "dance"), Map.entry("dance", "dance"), Map.entry("dancing", "dance"),
            Map.entry("sleeps", "sleep"), Map.entry("sleep", "sleep"), Map.entry("slept", "sleep"),
            Map.entry("cooks", "cook"), Map.entry("cook", "cook"), Map.entry("cooking", "cook"),
            Map.entry("writes", "write"), Map.entry("write", "write"), Map.entry("wrote", "write"),
            Map.entry("rides", "ride"), Map.entry("ride", "ride"), Map.entry("rode", "ride"),
            Map.entry("climbs", "climb"), Map.entry("climb", "climb"),
            Map.entry("goes", "go"), Map.entry("went", "go"), Map.entry("go", "go"),
            Map.entry("sees", "see"), Map.entry("saw", "see"), Map.entry("see", "see"),
            Map.entry("makes", "make"), Map.entry("made", "make"), Map.entry("make", "make"),
            Map.entry("loves", "love"), Map.entry("likes", "like"), Map.entry("helps", "help")
    );

    private final ModelRegistry registry;
    private final AppProperties props;
    private final ObjectMapper objectMapper;
    private final RestClient restClient;

    public AiProviderClient(AppProperties props, ObjectMapper objectMapper, ModelRegistry registry) {
        this.registry = registry;
        this.props = props;
        this.objectMapper = objectMapper;
        SimpleClientHttpRequestFactory factory = new SimpleClientHttpRequestFactory();
        factory.setConnectTimeout((int) Duration.ofSeconds(5).toMillis());
        factory.setReadTimeout((int) Duration.ofSeconds(150).toMillis());
        this.restClient = RestClient.builder().requestFactory(factory).build();
    }

    public ExpandResponse expandTopic(String rawTopic, String language, int branchCount, String modelConfigId) {
        String topic = rawTopic.trim();
        String lang = (language == null || language.isBlank()) ? "en" : language.trim();
        int count = Math.max(1, Math.min(branchCount, 10));

        Connection cfg = registry.resolve(Capability.LLM, modelConfigId);
        if (cfg != null) {
            try {
                ExpandResponse result = callLlmExpand(cfg, topic, lang, count);
                if (result == null) throw new IOException("empty expansion");
                return result;
            } catch (Exception ex) {
                handleRemoteFailure(modelConfigId, "主题拓展", ex);
            }
        } else if (!mockFallbackEnabled()) {
            throw new BizException(503, "请管理员配置文本模型");
        }

        return deterministicExpand(topic, count);
    }

    public AtlasResponse generateAtlas(String topic, List<String> labels, int width, int height, int cols, int rows, String modelConfigId) {
        Connection cfg = registry.resolve(Capability.IMAGE, modelConfigId);
        if (cfg != null) {
            try {
                return callRemoteImageAtlas(cfg, topic, labels, width, height, cols, rows);
            } catch (Exception ex) {
                handleRemoteFailure(modelConfigId, "插画生成", ex);
            }
        } else if (!mockFallbackEnabled()) {
            throw new BizException(503, "请管理员配置生图模型");
        }

        String dataUrl = renderProceduralAtlas(labels, width, height, cols, rows);
        return new AtlasResponse(dataUrl, width, height, true);
    }

    private void handleRemoteFailure(String selectedId, String operation, Exception ex) {
        String reason = switch (ex) {
            case RestClientResponseException http -> "供应商返回 HTTP " + http.getStatusCode().value();
            case ResourceAccessException ignored -> "无法连接供应商或请求超时";
            default -> "响应格式无效或图片读取失败";
        };
        log.warn("{}失败：{}", operation, reason);
        if (selectedId != null || !mockFallbackEnabled()) throw new BizException(502, operation + "失败：" + reason);
    }

    private ExpandResponse callLlmExpand(Connection cfg, String topic, String lang, int branchCount)
            throws IOException {
        String endpoint = cfg.baseUrl().replaceAll("/+$", "");
        if (!endpoint.endsWith("/chat/completions")) {
            endpoint = endpoint + "/chat/completions";
        }
        String systemPrompt = """
                You design a children's English vocabulary mindmap ("一词百练").
                Return ONLY one valid JSON object with fields:
                {"topic": string, "topicType": "thing"|"verb"|"abstract", "patternTopic": string,
                 "branches": [{"title": string, "role": "object"|"place"|"person"|"tool"|"manner"|"attribute"|"other",
                               "items": [4 short drawable lowercase words], "pattern": string}]}
                Rules:
                1. Exactly %d branches, each with 4 concrete drawable words (1-2 words, <=14 chars).
                2. Each branch pattern MUST contain {topic} once and {word} once, natural for kids.
                3. If topic is a conjugated verb (e.g. knows/runs/went), set topicType="verb" and patternTopic to base verb.
                """.formatted(branchCount);

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("model", cfg.model());
        body.put("temperature", 0.4);
        // 主题拓展只消费最终词表，关闭该模型的额外推理以缩短等待时间。
        if ("Qwen/Qwen3.5-4B".equals(cfg.model())
                && "api.siliconflow.cn".equalsIgnoreCase(URI.create(endpoint).getHost())) {
            body.put("enable_thinking", false);
        }
        body.put("messages", List.of(
                Map.of("role", "system", "content", systemPrompt),
                Map.of("role", "user", "content", "Topic: " + topic + ", Language: " + lang + ", Branches: " + branchCount)
        ));

        JsonNode resp = restClient.post()
                .uri(endpoint)
                .header("Authorization", "Bearer " + cfg.apiKey())
                .contentType(MediaType.APPLICATION_JSON)
                .body(body)
                .retrieve()
                .body(JsonNode.class);

        if (resp == null) {
            return null;
        }
        String content = resp.path("choices").path(0).path("message").path("content").asText("");
        if (content.isBlank()) {
            return null;
        }
        String jsonText = stripCodeFences(content);
        JsonNode root = objectMapper.readTree(jsonText);
        JsonNode branchesNode = root.path("branches");
        if (!branchesNode.isArray() || branchesNode.isEmpty()) {
            return null;
        }
        String topicType = root.path("topicType").asText("thing");
        String patternTopic = root.path("patternTopic").asText(topic).trim();
        if (patternTopic.isBlank()) {
            patternTopic = topic;
        }

        List<Branch> parsed = new ArrayList<>();
        for (JsonNode b : branchesNode) {
            String title = b.path("title").asText("").trim();
            String role = b.path("role").asText("other").trim();
            String pattern = b.path("pattern").asText("").trim();
            List<String> items = new ArrayList<>();
            if (b.path("items").isArray()) {
                for (JsonNode it : b.path("items")) {
                    String w = it.asText("").trim();
                    if (!w.isEmpty()) {
                        items.add(w);
                    }
                }
            }
            if (title.isEmpty() || items.isEmpty()) {
                continue;
            }
            if (!hasExactPlaceholders(pattern)) {
                pattern = "verb".equals(topicType)
                        ? "I can {topic} with {word}."
                        : "My {topic} has {word}.";
            }
            parsed.add(new Branch(title, items, pattern, role.isEmpty() ? "other" : role));
        }
        if (parsed.isEmpty()) {
            return null;
        }
        return new ExpandResponse(topic, topicType, patternTopic, parsed);
    }

    private AtlasResponse callRemoteImageAtlas(Connection cfg, String topic, List<String> labels,
                                        int width, int height, int cols, int rows) throws IOException {
        String endpoint = cfg.baseUrl().replaceAll("/+$", "");
        if (!endpoint.endsWith("/images/generations")) {
            endpoint = endpoint + "/images/generations";
        }
        String prompt = "Cute hand-drawn ink and watercolor sticker sheet on warm cream paper #f8f4ea, "
                + cols + " columns by " + rows + " rows strictly aligned grid, >=16% margin inside every cell, "
                + "NO text, NO letters, NO numbers, NO grid lines, NO borders. Topic: "
                + (topic == null ? "" : topic) + ". Items in reading order: " + String.join(", ", labels);

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("model", cfg.model());
        body.put("prompt", prompt);
        if (cfg.protocol() == Protocol.SILICONFLOW) {
            body.put("image_size", "1024x1024");
            body.put("num_inference_steps", 20);
            body.put("guidance_scale", 7.5);
        } else {
            body.put("size", width + "x" + height);
            body.put("response_format", "b64_json");
        }

        JsonNode resp = restClient.post()
                .uri(endpoint)
                .header("Authorization", "Bearer " + cfg.apiKey())
                .contentType(MediaType.APPLICATION_JSON)
                .body(body)
                .retrieve()
                .body(JsonNode.class);

        if (resp == null) throw new IOException("empty image response");
        if (cfg.protocol() == Protocol.SILICONFLOW) {
            return AtlasImage.download(resp.path("images").path(0).path("url").asText());
        }
        String encoded = resp.path("dataUrl").asText("");
        if (encoded.isBlank()) encoded = resp.path("data").path(0).path("b64_json").asText("");
        if (!encoded.isBlank()) return AtlasImage.fromBase64(encoded);
        return AtlasImage.download(resp.path("data").path(0).path("url").asText());
    }

    /** 高质量确定性本地主题拓展（内置 8 组儿童英语主题词库 + 动词识别 + 通用主题回退）。 */
    public ExpandResponse deterministicExpand(String rawTopic, int branchCount) {
        String topic = rawTopic.trim();
        String key = topic.toLowerCase(Locale.ROOT);

        List<Branch> curated = curatedBranches(key);
        if (curated != null) {
            return new ExpandResponse(topic, "thing", topic, adjustBranchCount(curated, branchCount, "thing"));
        }

        if (VERB_BASE_FORMS.containsKey(key)) {
            String base = VERB_BASE_FORMS.get(key);
            List<Branch> verbBranches = List.of(
                    new Branch("Objects", List.of("book", "ball", "apple", "star"), "I can {topic} the {word}.", "object"),
                    new Branch("Places", List.of("park", "home", "school", "beach"), "We {topic} at the {word}.", "place"),
                    new Branch("People", List.of("mom", "dad", "friend", "teacher"), "My {word} can {topic}.", "person"),
                    new Branch("Animals", List.of("cat", "dog", "bird", "rabbit"), "A little {word} can {topic}.", "other"),
                    new Branch("Tools", List.of("pencil", "cup", "bag", "bell"), "I {topic} with a {word}.", "tool"),
                    new Branch("Time", List.of("morning", "noon", "sunset", "night"), "We {topic} at {word}.", "other"),
                    new Branch("Manner", List.of("fast", "well", "happily", "quietly"), "I can {topic} very {word}.", "manner")
            );
            return new ExpandResponse(topic, "verb", base, adjustBranchCount(verbBranches, branchCount, "verb"));
        }

        List<Branch> generic = List.of(
                new Branch("Colors", List.of("red", "blue", "yellow", "green"), "This {topic} is {word}.", "attribute"),
                new Branch("Shapes", List.of("round", "square", "star", "heart"), "My {topic} looks {word}.", "attribute"),
                new Branch("Sizes", List.of("big", "small", "tall", "tiny"), "Look at the {word} {topic}.", "attribute"),
                new Branch("Places", List.of("home", "park", "school", "garden"), "I see a {topic} in the {word}.", "place"),
                new Branch("Actions", List.of("draw", "hold", "share", "find"), "Let us {word} the {topic}.", "other"),
                new Branch("Friends", List.of("cat", "bird", "bear", "bunny"), "A {word} likes this {topic}.", "person"),
                new Branch("Fun", List.of("gift", "hat", "bell", "kite"), "Put a {word} near the {topic}.", "object")
        );
        return new ExpandResponse(topic, "thing", topic, adjustBranchCount(generic, branchCount, "thing"));
    }

    private List<Branch> curatedBranches(String key) {
        return switch (key) {
            case "animal", "animals" -> List.of(
                    new Branch("Pets", List.of("cat", "dog", "rabbit", "hamster"), "A cute {word} is my favorite {topic}.", "other"),
                    new Branch("Farm", List.of("cow", "pig", "duck", "sheep"), "I see a {word} with farm {topic}.", "place"),
                    new Branch("Wild", List.of("lion", "tiger", "elephant", "monkey"), "A big {word} lives with wild {topic}.", "object"),
                    new Branch("Birds", List.of("owl", "parrot", "eagle", "swan"), "The {word} is a flying {topic}.", "other"),
                    new Branch("Ocean", List.of("fish", "whale", "crab", "turtle"), "A {word} swims with sea {topic}.", "place"),
                    new Branch("Homes", List.of("forest", "pond", "nest", "cave"), "Many {topic} live in the {word}.", "place"),
                    new Branch("Food", List.of("grass", "carrot", "berry", "honey"), "Hungry {topic} eat fresh {word}.", "object")
            );
            case "apple", "apples" -> List.of(
                    new Branch("Colors", List.of("red", "green", "yellow", "pink"), "My {topic} is {word}.", "attribute"),
                    new Branch("Parts", List.of("stem", "leaf", "seed", "peel"), "Look at the {topic} {word}.", "object"),
                    new Branch("Taste", List.of("sweet", "crisp", "juicy", "fresh"), "This {topic} tastes {word}.", "attribute"),
                    new Branch("Treats", List.of("pie", "juice", "jam", "cake"), "We make yummy {topic} {word}.", "object"),
                    new Branch("Places", List.of("tree", "basket", "farm", "kitchen"), "The {topic} is in the {word}.", "place"),
                    new Branch("Actions", List.of("wash", "slice", "bite", "share"), "Let us {word} the {topic}.", "other"),
                    new Branch("Friends", List.of("worm", "bee", "bird", "ant"), "A little {word} likes my {topic}.", "other")
            );
            case "tree", "trees" -> List.of(
                    new Branch("Parts", List.of("leaf", "branch", "trunk", "root"), "The {topic} has a strong {word}.", "object"),
                    new Branch("Seasons", List.of("spring", "summer", "autumn", "winter"), "The {topic} changes in {word}.", "other"),
                    new Branch("Animals", List.of("bird", "squirrel", "owl", "monkey"), "A little {word} sits in the {topic}.", "other"),
                    new Branch("Fruits", List.of("apple", "pear", "peach", "cherry"), "A sweet {word} grows on the {topic}.", "object"),
                    new Branch("Needs", List.of("sun", "rain", "soil", "wind"), "The {topic} needs {word} to grow.", "other"),
                    new Branch("Places", List.of("park", "forest", "garden", "hill"), "I see a tall {topic} in the {word}.", "place"),
                    new Branch("Uses", List.of("shade", "wood", "paper", "swing"), "The {topic} gives us {word}.", "tool")
            );
            case "food", "foods" -> List.of(
                    new Branch("Fruits", List.of("apple", "banana", "grape", "orange"), "A {word} is healthy {topic}.", "object"),
                    new Branch("Morning", List.of("bread", "egg", "milk", "cereal"), "I eat {word} as morning {topic}.", "object"),
                    new Branch("Meals", List.of("rice", "noodle", "soup", "salad"), "Warm {word} is tasty {topic}.", "object"),
                    new Branch("Snacks", List.of("cake", "cookie", "cheese", "yogurt"), "Sweet {word} is fun {topic}.", "object"),
                    new Branch("Taste", List.of("sweet", "salty", "spicy", "sour"), "This {topic} tastes {word}.", "attribute"),
                    new Branch("Tools", List.of("spoon", "fork", "bowl", "plate"), "I enjoy {topic} with a {word}.", "tool"),
                    new Branch("Places", List.of("kitchen", "table", "market", "picnic"), "We share {topic} at the {word}.", "place")
            );
            case "color", "colors", "colour", "colours" -> List.of(
                    new Branch("Warm", List.of("red", "orange", "yellow", "gold"), "Bright {word} is a warm {topic}.", "attribute"),
                    new Branch("Cool", List.of("blue", "green", "purple", "teal"), "Soft {word} is a cool {topic}.", "attribute"),
                    new Branch("Nature", List.of("sky", "grass", "sun", "rose"), "The {word} shows lovely {topic}.", "object"),
                    new Branch("Art", List.of("crayon", "brush", "paint", "pencil"), "I draw {topic} with a {word}.", "tool"),
                    new Branch("Fruits", List.of("cherry", "lemon", "plum", "kiwi"), "A {word} has a bright {topic}.", "object"),
                    new Branch("Clothes", List.of("hat", "coat", "dress", "shoe"), "My {word} has a nice {topic}.", "object"),
                    new Branch("Feelings", List.of("happy", "calm", "bright", "soft"), "This {topic} feels {word}.", "manner")
            );
            case "weather" -> List.of(
                    new Branch("Sky", List.of("sun", "cloud", "rainbow", "star"), "Look at the {word} in this {topic}.", "object"),
                    new Branch("Wet", List.of("rain", "snow", "fog", "storm"), "We see {word} in cool {topic}.", "other"),
                    new Branch("Wind", List.of("breeze", "kite", "leaf", "windmill"), "The {word} moves in windy {topic}.", "object"),
                    new Branch("Clothes", List.of("coat", "hat", "boot", "scarf"), "I wear a {word} for the {topic}.", "object"),
                    new Branch("Gear", List.of("umbrella", "glasses", "gloves", "raincoat"), "Bring your {word} for this {topic}.", "tool"),
                    new Branch("Feel", List.of("hot", "cold", "warm", "cool"), "Today the {topic} feels {word}.", "attribute"),
                    new Branch("Seasons", List.of("spring", "summer", "autumn", "winter"), "The {topic} changes in {word}.", "other")
            );
            case "school" -> List.of(
                    new Branch("Supplies", List.of("pencil", "eraser", "ruler", "crayon"), "I bring a {word} to {topic}.", "tool"),
                    new Branch("Reading", List.of("book", "notebook", "map", "globe"), "We read a {word} at {topic}.", "object"),
                    new Branch("Places", List.of("classroom", "library", "gym", "garden"), "I love the {word} at {topic}.", "place"),
                    new Branch("People", List.of("teacher", "friend", "buddy", "nurse"), "My {word} smiles at {topic}.", "person"),
                    new Branch("Room", List.of("desk", "chair", "board", "clock"), "There is a {word} in {topic}.", "object"),
                    new Branch("Subjects", List.of("math", "music", "art", "science"), "We learn {word} at {topic}.", "other"),
                    new Branch("Daily", List.of("bus", "bike", "bag", "bell"), "The {word} helps me at {topic}.", "tool")
            );
            case "family" -> List.of(
                    new Branch("Parents", List.of("mom", "dad", "aunt", "uncle"), "My {word} loves our {topic}.", "person"),
                    new Branch("Kids", List.of("sister", "brother", "baby", "cousin"), "My {word} plays with our {topic}.", "person"),
                    new Branch("Elders", List.of("grandma", "grandpa", "nana", "papa"), "My {word} tells {topic} stories.", "person"),
                    new Branch("Home", List.of("house", "sofa", "kitchen", "garden"), "Our {topic} stays in the {word}.", "place"),
                    new Branch("Fun", List.of("dinner", "picnic", "game", "walk"), "Our {topic} enjoys a {word}.", "other"),
                    new Branch("Pets", List.of("dog", "cat", "bird", "fish"), "Our {topic} feeds the {word}.", "other"),
                    new Branch("Love", List.of("heart", "hug", "smile", "gift"), "Our {topic} shares a {word}.", "attribute")
            );
            default -> null;
        };
    }

    private List<Branch> adjustBranchCount(List<Branch> source, int targetCount, String topicType) {
        if (source.size() == targetCount) {
            return source;
        }
        if (source.size() > targetCount) {
            return new ArrayList<>(source.subList(0, targetCount));
        }
        List<Branch> out = new ArrayList<>(source);
        List<Branch> extras = List.of(
                new Branch("Extra", List.of("star", "moon", "cloud", "sun"),
                        "verb".equals(topicType) ? "I {topic} under the {word}." : "See the {word} with {topic}.", "other"),
                new Branch("More", List.of("cup", "box", "key", "bell"),
                        "verb".equals(topicType) ? "We {topic} near the {word}." : "Find a {word} for {topic}.", "object"),
                new Branch("Bonus", List.of("smile", "song", "story", "game"),
                        "verb".equals(topicType) ? "We {topic} in a {word}." : "Enjoy a {word} about {topic}.", "other")
        );
        int idx = 0;
        while (out.size() < targetCount) {
            out.add(extras.get(idx % extras.size()));
            idx++;
        }
        return out;
    }

    /**
     * 绘制米白底 #f8f4ea 的 cols × rows 无字手绘风可爱插画图集。
     * 每格四边留白 >= 18%，无网格线、无任何文字，保证前端 Yct 前景投影切分算法精确切出每一格。
     */
    public String renderProceduralAtlas(List<String> labels, int width, int height, int cols, int rows) {
        BufferedImage img = new BufferedImage(width, height, BufferedImage.TYPE_INT_RGB);
        Graphics2D g = img.createGraphics();
        try {
            g.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON);
            g.setRenderingHint(RenderingHints.KEY_STROKE_CONTROL, RenderingHints.VALUE_STROKE_PURE);
            g.setColor(CREAM_BG);
            g.fillRect(0, 0, width, height);

            double cellW = (double) width / cols;
            double cellH = (double) height / rows;
            int totalCells = Math.min(labels.size(), cols * rows);

            for (int i = 0; i < totalCells; i++) {
                int c = i % cols;
                int r = i / cols;
                // 四边各留 20% 空白（>= 16%），保证格间投影直方图为 0
                double padX = cellW * 0.20;
                double padY = cellH * 0.20;
                double x = c * cellW + padX;
                double y = r * cellH + padY;
                double w = cellW - 2 * padX;
                double h = cellH - 2 * padY;
                double side = Math.min(w, h);
                double cx = x + w / 2.0;
                double cy = y + h / 2.0;
                String label = labels.get(i) == null ? "item" + i : labels.get(i).trim();
                drawCuteIllustration(g, label, cx, cy, side, i);
            }
        } finally {
            g.dispose();
        }

        try (ByteArrayOutputStream baos = new ByteArrayOutputStream()) {
            ImageIO.write(img, "png", baos);
            return "data:image/png;base64," + Base64.getEncoder().encodeToString(baos.toByteArray());
        } catch (IOException e) {
            throw new BizException(500, "生成插画图集 PNG 失败: " + e.getMessage());
        }
    }

    private void drawCuteIllustration(Graphics2D g, String label, double cx, double cy, double side, int index) {
        String key = label.toLowerCase(Locale.ROOT);
        int hash = Math.abs(key.hashCode() + index * 31);
        Color primary = colorForKeyword(key, hash);
        Color secondary = PASTEL_PALETTE[(hash + 3) % PASTEL_PALETTE.length];
        float strokeW = (float) Math.max(2.0, side * 0.042);
        BasicStroke inkStroke = new BasicStroke(strokeW, BasicStroke.CAP_ROUND, BasicStroke.JOIN_ROUND);
        g.setStroke(inkStroke);

        double r = side * 0.42;
        if (containsAny(key, "sun", "star", "yellow", "gold", "bright", "warm", "summer", "morning")) {
            drawStarOrSun(g, cx, cy, r, primary, key.contains("sun"));
        } else if (containsAny(key, "apple", "pear", "peach", "cherry", "orange", "fruit", "berry", "plum", "lemon", "kiwi")) {
            drawFruit(g, cx, cy, r, primary);
        } else if (containsAny(key, "tree", "leaf", "forest", "garden", "grass", "park", "branch", "plant", "spring", "autumn")) {
            drawTreeOrLeaf(g, cx, cy, r, primary, key.contains("leaf"));
        } else if (containsAny(key, "cat", "dog", "rabbit", "bunny", "bear", "lion", "tiger", "fox", "owl", "monkey", "panda", "cow", "pig", "sheep", "hamster", "squirrel", "pet")) {
            drawAnimalFace(g, cx, cy, r, primary, secondary, hash % 3);
        } else if (containsAny(key, "fish", "whale", "duck", "bird", "parrot", "eagle", "swan", "turtle", "crab", "bee")) {
            drawBirdOrFish(g, cx, cy, r, primary, secondary, containsAny(key, "fish", "whale", "turtle", "crab"));
        } else if (containsAny(key, "cloud", "rain", "snow", "fog", "storm", "wind", "sky", "breeze", "winter")) {
            drawCloud(g, cx, cy, r, primary, containsAny(key, "rain", "snow", "storm"));
        } else if (containsAny(key, "house", "home", "school", "library", "classroom", "farm", "shop", "kitchen", "gym")) {
            drawHouse(g, cx, cy, r, primary, secondary);
        } else if (containsAny(key, "book", "notebook", "map", "board", "paper", "card")) {
            drawBook(g, cx, cy, r, primary, secondary);
        } else if (containsAny(key, "heart", "love", "hug", "smile", "mom", "dad", "sister", "brother", "baby", "grandma", "grandpa", "friend", "teacher")) {
            drawHeartOrSmile(g, cx, cy, r, primary, containsAny(key, "heart", "love", "hug"));
        } else if (containsAny(key, "cake", "pie", "cookie", "cup", "milk", "juice", "soup", "bowl", "bread")) {
            drawCupcakeOrMug(g, cx, cy, r, primary, secondary);
        } else {
            switch (hash % 6) {
                case 0 -> drawFlower(g, cx, cy, r, primary, secondary);
                case 1 -> drawBalloon(g, cx, cy, r, primary);
                case 2 -> drawGiftBox(g, cx, cy, r, primary, secondary);
                case 3 -> drawStarOrSun(g, cx, cy, r, primary, false);
                case 4 -> drawHouse(g, cx, cy, r, primary, secondary);
                default -> drawFruit(g, cx, cy, r, primary);
            }
        }
    }

    private Color colorForKeyword(String key, int hash) {
        if (key.contains("red") || key.contains("cherry") || key.contains("apple") || key.contains("heart") || key.contains("rose")) {
            return new Color(0xE0, 0x5A, 0x4E);
        }
        if (key.contains("blue") || key.contains("sky") || key.contains("ocean") || key.contains("rain") || key.contains("fish") || key.contains("whale")) {
            return new Color(0x5E, 0xA3, 0xD6);
        }
        if (key.contains("green") || key.contains("tree") || key.contains("leaf") || key.contains("grass") || key.contains("pear") || key.contains("kiwi")) {
            return new Color(0x73, 0xB3, 0x72);
        }
        if (key.contains("yellow") || key.contains("sun") || key.contains("lemon") || key.contains("banana") || key.contains("gold") || key.contains("star") || key.contains("bee")) {
            return new Color(0xF2, 0xC1, 0x4E);
        }
        if (key.contains("orange") || key.contains("carrot") || key.contains("fox") || key.contains("tiger") || key.contains("autumn")) {
            return new Color(0xEE, 0x92, 0x4B);
        }
        if (key.contains("pink") || key.contains("peach") || key.contains("pig") || key.contains("flower")) {
            return new Color(0xF0, 0x91, 0xA9);
        }
        if (key.contains("purple") || key.contains("plum") || key.contains("grape")) {
            return new Color(0xA6, 0x7B, 0xC9);
        }
        return PASTEL_PALETTE[hash % PASTEL_PALETTE.length];
    }

    private void drawStarOrSun(Graphics2D g, double cx, double cy, double r, Color fill, boolean isSun) {
        if (isSun) {
            g.setColor(fill);
            double inner = r * 0.62;
            g.fill(new Ellipse2D.Double(cx - inner, cy - inner, inner * 2, inner * 2));
            g.setColor(INK_COLOR);
            g.draw(new Ellipse2D.Double(cx - inner, cy - inner, inner * 2, inner * 2));
            for (int k = 0; k < 8; k++) {
                double ang = k * Math.PI / 4.0;
                double x1 = cx + Math.cos(ang) * (inner * 1.18);
                double y1 = cy + Math.sin(ang) * (inner * 1.18);
                double x2 = cx + Math.cos(ang) * (r * 0.98);
                double y2 = cy + Math.sin(ang) * (r * 0.98);
                g.drawLine((int) Math.round(x1), (int) Math.round(y1), (int) Math.round(x2), (int) Math.round(y2));
            }
            return;
        }
        Polygon star = new Polygon();
        for (int k = 0; k < 10; k++) {
            double ang = -Math.PI / 2 + k * Math.PI / 5.0;
            double rad = (k % 2 == 0) ? r : r * 0.48;
            star.addPoint((int) Math.round(cx + Math.cos(ang) * rad), (int) Math.round(cy + Math.sin(ang) * rad));
        }
        g.setColor(fill);
        g.fillPolygon(star);
        g.setColor(INK_COLOR);
        g.drawPolygon(star);
    }

    private void drawFruit(Graphics2D g, double cx, double cy, double r, Color fill) {
        Ellipse2D body = new Ellipse2D.Double(cx - r * 0.85, cy - r * 0.65, r * 1.7, r * 1.55);
        g.setColor(fill);
        g.fill(body);
        g.setColor(INK_COLOR);
        g.draw(body);
        // 茎与小叶
        g.drawLine((int) cx, (int) (cy - r * 0.62), (int) (cx + r * 0.08), (int) (cy - r * 0.95));
        Ellipse2D leaf = new Ellipse2D.Double(cx + r * 0.05, cy - r * 0.96, r * 0.55, r * 0.28);
        g.setColor(new Color(0x73, 0xB3, 0x72));
        g.fill(leaf);
        g.setColor(INK_COLOR);
        g.draw(leaf);
        // 高光
        g.setColor(new Color(255, 255, 255, 180));
        g.fill(new Ellipse2D.Double(cx - r * 0.45, cy - r * 0.35, r * 0.26, r * 0.42));
    }

    private void drawTreeOrLeaf(Graphics2D g, double cx, double cy, double r, Color fill, boolean leafOnly) {
        if (leafOnly) {
            Path2D p = new Path2D.Double();
            p.moveTo(cx - r * 0.8, cy + r * 0.5);
            p.quadTo(cx - r * 0.5, cy - r * 0.8, cx + r * 0.85, cy - r * 0.6);
            p.quadTo(cx + r * 0.5, cy + r * 0.75, cx - r * 0.8, cy + r * 0.5);
            p.closePath();
            g.setColor(fill);
            g.fill(p);
            g.setColor(INK_COLOR);
            g.draw(p);
            g.drawLine((int) (cx - r * 0.75), (int) (cy + r * 0.45), (int) (cx + r * 0.6), (int) (cy - r * 0.4));
            return;
        }
        // 树干
        RoundRectangle2D trunk = new RoundRectangle2D.Double(cx - r * 0.2, cy + r * 0.05, r * 0.4, r * 0.85, r * 0.12, r * 0.12);
        g.setColor(new Color(0xA6, 0x74, 0x4F));
        g.fill(trunk);
        g.setColor(INK_COLOR);
        g.draw(trunk);
        // 树冠三圆
        Ellipse2D c1 = new Ellipse2D.Double(cx - r * 0.78, cy - r * 0.55, r * 0.95, r * 0.9);
        Ellipse2D c2 = new Ellipse2D.Double(cx - r * 0.17, cy - r * 0.55, r * 0.95, r * 0.9);
        Ellipse2D c3 = new Ellipse2D.Double(cx - r * 0.52, cy - r * 0.92, r * 1.04, r * 0.95);
        g.setColor(fill);
        g.fill(c1);
        g.fill(c2);
        g.fill(c3);
        g.setColor(INK_COLOR);
        g.draw(c1);
        g.draw(c2);
        g.draw(c3);
    }

    private void drawAnimalFace(Graphics2D g, double cx, double cy, double r, Color fill, Color earFill, int earType) {
        if (earType == 0) {
            // 尖耳（猫/狐狸）
            Polygon leftEar = new Polygon(
                    new int[]{(int) (cx - r * 0.7), (int) (cx - r * 0.55), (int) (cx - r * 0.15)},
                    new int[]{(int) (cy - r * 0.25), (int) (cy - r * 0.95), (int) (cy - r * 0.55)}, 3);
            Polygon rightEar = new Polygon(
                    new int[]{(int) (cx + r * 0.7), (int) (cx + r * 0.55), (int) (cx + r * 0.15)},
                    new int[]{(int) (cy - r * 0.25), (int) (cy - r * 0.95), (int) (cy - r * 0.55)}, 3);
            g.setColor(earFill);
            g.fillPolygon(leftEar);
            g.fillPolygon(rightEar);
            g.setColor(INK_COLOR);
            g.drawPolygon(leftEar);
            g.drawPolygon(rightEar);
        } else {
            // 圆耳（熊/狗/兔）
            double ew = earType == 1 ? r * 0.5 : r * 0.36;
            double eh = earType == 1 ? r * 0.5 : r * 0.75;
            Ellipse2D le = new Ellipse2D.Double(cx - r * 0.78, cy - r * 0.95, ew, eh);
            Ellipse2D re = new Ellipse2D.Double(cx + r * 0.78 - ew, cy - r * 0.95, ew, eh);
            g.setColor(earFill);
            g.fill(le);
            g.fill(re);
            g.setColor(INK_COLOR);
            g.draw(le);
            g.draw(re);
        }
        Ellipse2D head = new Ellipse2D.Double(cx - r * 0.75, cy - r * 0.55, r * 1.5, r * 1.38);
        g.setColor(fill);
        g.fill(head);
        g.setColor(INK_COLOR);
        g.draw(head);
        // 眼睛与微笑
        double eyeR = Math.max(2.5, r * 0.09);
        g.fill(new Ellipse2D.Double(cx - r * 0.32 - eyeR, cy - r * 0.05 - eyeR, eyeR * 2, eyeR * 2));
        g.fill(new Ellipse2D.Double(cx + r * 0.32 - eyeR, cy - r * 0.05 - eyeR, eyeR * 2, eyeR * 2));
        g.draw(new Arc2D.Double(cx - r * 0.22, cy + r * 0.1, r * 0.44, r * 0.3, 200, 140, Arc2D.OPEN));
    }

    private void drawBirdOrFish(Graphics2D g, double cx, double cy, double r, Color fill, Color wingFill, boolean isFish) {
        if (isFish) {
            Polygon tail = new Polygon(
                    new int[]{(int) (cx + r * 0.45), (int) (cx + r * 0.95), (int) (cx + r * 0.95)},
                    new int[]{(int) cy, (int) (cy - r * 0.45), (int) (cy + r * 0.45)}, 3);
            g.setColor(wingFill);
            g.fillPolygon(tail);
            g.setColor(INK_COLOR);
            g.drawPolygon(tail);
        }
        Ellipse2D body = new Ellipse2D.Double(cx - r * 0.8, cy - r * 0.52, r * 1.45, r * 1.05);
        g.setColor(fill);
        g.fill(body);
        g.setColor(INK_COLOR);
        g.draw(body);
        Ellipse2D wing = new Ellipse2D.Double(cx - r * 0.25, cy - r * 0.1, r * 0.65, r * 0.4);
        g.setColor(wingFill);
        g.fill(wing);
        g.setColor(INK_COLOR);
        g.draw(wing);
        double eyeR = Math.max(2.5, r * 0.09);
        g.fill(new Ellipse2D.Double(cx - r * 0.45 - eyeR, cy - r * 0.15 - eyeR, eyeR * 2, eyeR * 2));
    }

    private void drawCloud(Graphics2D g, double cx, double cy, double r, Color fill, boolean hasDrops) {
        Ellipse2D c1 = new Ellipse2D.Double(cx - r * 0.85, cy - r * 0.35, r * 0.8, r * 0.72);
        Ellipse2D c2 = new Ellipse2D.Double(cx + r * 0.05, cy - r * 0.35, r * 0.8, r * 0.72);
        Ellipse2D c3 = new Ellipse2D.Double(cx - r * 0.45, cy - r * 0.72, r * 0.95, r * 0.9);
        g.setColor(fill);
        g.fill(c1);
        g.fill(c2);
        g.fill(c3);
        g.setColor(INK_COLOR);
        g.draw(c1);
        g.draw(c2);
        g.draw(c3);
        if (hasDrops) {
            for (int k = -1; k <= 1; k++) {
                double dx = cx + k * r * 0.38;
                g.drawLine((int) dx, (int) (cy + r * 0.5), (int) (dx - r * 0.1), (int) (cy + r * 0.88));
            }
        }
    }

    private void drawHouse(Graphics2D g, double cx, double cy, double r, Color wall, Color roof) {
        RoundRectangle2D body = new RoundRectangle2D.Double(cx - r * 0.65, cy - r * 0.08, r * 1.3, r * 0.95, r * 0.12, r * 0.12);
        g.setColor(wall);
        g.fill(body);
        g.setColor(INK_COLOR);
        g.draw(body);
        Polygon roofPoly = new Polygon(
                new int[]{(int) (cx - r * 0.88), (int) cx, (int) (cx + r * 0.88)},
                new int[]{(int) (cy - r * 0.02), (int) (cy - r * 0.88), (int) (cy - r * 0.02)}, 3);
        g.setColor(roof);
        g.fillPolygon(roofPoly);
        g.setColor(INK_COLOR);
        g.drawPolygon(roofPoly);
        RoundRectangle2D door = new RoundRectangle2D.Double(cx - r * 0.2, cy + r * 0.3, r * 0.4, r * 0.56, r * 0.1, r * 0.1);
        g.setColor(CREAM_BG);
        g.fill(door);
        g.setColor(INK_COLOR);
        g.draw(door);
    }

    private void drawBook(Graphics2D g, double cx, double cy, double r, Color cover, Color pages) {
        RoundRectangle2D rect = new RoundRectangle2D.Double(cx - r * 0.72, cy - r * 0.82, r * 1.44, r * 1.64, r * 0.18, r * 0.18);
        g.setColor(cover);
        g.fill(rect);
        g.setColor(INK_COLOR);
        g.draw(rect);
        RoundRectangle2D inner = new RoundRectangle2D.Double(cx - r * 0.42, cy - r * 0.5, r * 0.88, r * 0.42, r * 0.1, r * 0.1);
        g.setColor(pages);
        g.fill(inner);
        g.setColor(INK_COLOR);
        g.draw(inner);
        g.drawLine((int) (cx - r * 0.5), (int) (cy - r * 0.8), (int) (cx - r * 0.5), (int) (cy + r * 0.8));
    }

    private void drawHeartOrSmile(Graphics2D g, double cx, double cy, double r, Color fill, boolean isHeart) {
        if (isHeart) {
            Path2D heart = new Path2D.Double();
            heart.moveTo(cx, cy + r * 0.8);
            heart.curveTo(cx - r * 1.15, cy + r * 0.1, cx - r * 0.95, cy - r * 0.95, cx, cy - r * 0.35);
            heart.curveTo(cx + r * 0.95, cy - r * 0.95, cx + r * 1.15, cy + r * 0.1, cx, cy + r * 0.8);
            heart.closePath();
            g.setColor(fill);
            g.fill(heart);
            g.setColor(INK_COLOR);
            g.draw(heart);
            return;
        }
        Ellipse2D face = new Ellipse2D.Double(cx - r * 0.8, cy - r * 0.8, r * 1.6, r * 1.6);
        g.setColor(fill);
        g.fill(face);
        g.setColor(INK_COLOR);
        g.draw(face);
        double eyeR = Math.max(2.5, r * 0.09);
        g.fill(new Ellipse2D.Double(cx - r * 0.3 - eyeR, cy - r * 0.2 - eyeR, eyeR * 2, eyeR * 2));
        g.fill(new Ellipse2D.Double(cx + r * 0.3 - eyeR, cy - r * 0.2 - eyeR, eyeR * 2, eyeR * 2));
        g.draw(new Arc2D.Double(cx - r * 0.35, cy - r * 0.1, r * 0.7, r * 0.55, 200, 140, Arc2D.OPEN));
    }

    private void drawCupcakeOrMug(Graphics2D g, double cx, double cy, double r, Color base, Color top) {
        Polygon cup = new Polygon(
                new int[]{(int) (cx - r * 0.65), (int) (cx + r * 0.65), (int) (cx + r * 0.48), (int) (cx - r * 0.48)},
                new int[]{(int) (cy + r * 0.02), (int) (cy + r * 0.02), (int) (cy + r * 0.82), (int) (cy + r * 0.82)}, 4);
        g.setColor(base);
        g.fillPolygon(cup);
        g.setColor(INK_COLOR);
        g.drawPolygon(cup);
        Ellipse2D frosting = new Ellipse2D.Double(cx - r * 0.74, cy - r * 0.68, r * 1.48, r * 0.88);
        g.setColor(top);
        g.fill(frosting);
        g.setColor(INK_COLOR);
        g.draw(frosting);
    }

    private void drawFlower(Graphics2D g, double cx, double cy, double r, Color petal, Color center) {
        double pr = r * 0.42;
        for (int k = 0; k < 5; k++) {
            double ang = -Math.PI / 2 + k * 2 * Math.PI / 5.0;
            double px = cx + Math.cos(ang) * r * 0.46;
            double py = cy + Math.sin(ang) * r * 0.46;
            Ellipse2D p = new Ellipse2D.Double(px - pr, py - pr, pr * 2, pr * 2);
            g.setColor(petal);
            g.fill(p);
            g.setColor(INK_COLOR);
            g.draw(p);
        }
        Ellipse2D mid = new Ellipse2D.Double(cx - r * 0.34, cy - r * 0.34, r * 0.68, r * 0.68);
        g.setColor(center);
        g.fill(mid);
        g.setColor(INK_COLOR);
        g.draw(mid);
    }

    private void drawBalloon(Graphics2D g, double cx, double cy, double r, Color fill) {
        Ellipse2D bal = new Ellipse2D.Double(cx - r * 0.62, cy - r * 0.88, r * 1.24, r * 1.38);
        g.setColor(fill);
        g.fill(bal);
        g.setColor(INK_COLOR);
        g.draw(bal);
        g.draw(new CubicCurve2D.Double(cx, cy + r * 0.5, cx - r * 0.18, cy + r * 0.7, cx + r * 0.18, cy + r * 0.82, cx, cy + r * 0.96));
    }

    private void drawGiftBox(Graphics2D g, double cx, double cy, double r, Color box, Color ribbon) {
        RoundRectangle2D rect = new RoundRectangle2D.Double(cx - r * 0.7, cy - r * 0.45, r * 1.4, r * 1.25, r * 0.14, r * 0.14);
        g.setColor(box);
        g.fill(rect);
        g.setColor(INK_COLOR);
        g.draw(rect);
        g.setColor(ribbon);
        g.fillRect((int) (cx - r * 0.12), (int) (cy - r * 0.45), (int) (r * 0.24), (int) (r * 1.25));
        g.fillRect((int) (cx - r * 0.7), (int) (cy + r * 0.05), (int) (r * 1.4), (int) (r * 0.22));
        g.setColor(INK_COLOR);
        g.draw(rect);
        g.draw(new Ellipse2D.Double(cx - r * 0.42, cy - r * 0.82, r * 0.42, r * 0.38));
        g.draw(new Ellipse2D.Double(cx, cy - r * 0.82, r * 0.42, r * 0.38));
    }

    private boolean containsAny(String text, String... keywords) {
        for (String kw : keywords) {
            if (text.contains(kw)) {
                return true;
            }
        }
        return false;
    }

    private boolean hasExactPlaceholders(String pattern) {
        if (pattern == null || pattern.isBlank()) {
            return false;
        }
        int t1 = pattern.indexOf("{topic}");
        int w1 = pattern.indexOf("{word}");
        return t1 >= 0 && pattern.indexOf("{topic}", t1 + 7) < 0
                && w1 >= 0 && pattern.indexOf("{word}", w1 + 6) < 0;
    }

    private String stripCodeFences(String raw) {
        String s = raw.trim();
        if (s.startsWith("```")) {
            int nl = s.indexOf('\n');
            if (nl >= 0) {
                s = s.substring(nl + 1);
            }
            int end = s.lastIndexOf("```");
            if (end >= 0) {
                s = s.substring(0, end);
            }
        }
        return s.trim();
    }

    private boolean mockFallbackEnabled() {
        return props.ai() == null || props.ai().mockFallback();
    }
}
