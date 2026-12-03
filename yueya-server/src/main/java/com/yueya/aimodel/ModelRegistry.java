package com.yueya.aimodel;

import com.yueya.common.BizException;
import com.yueya.common.UserContext;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.DataClassRowMapper;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.net.URI;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.List;
import java.util.Set;
import java.util.UUID;

import static com.yueya.aimodel.ModelConfig.*;

@Service
public class ModelRegistry {
    private static final String ACTIVE = """
            FROM ai_model m JOIN ai_provider p ON m.provider_id=p.id
            LEFT JOIN ai_model_default d ON d.capability=m.capability
            WHERE m.enabled=1 AND p.enabled=1 AND m.capability IN ('LLM','IMAGE')
            """;
    private final JdbcTemplate db;
    private final ModelCredentials credentials;
    private final Set<Long> adminIds;

    public ModelRegistry(JdbcTemplate db, ModelCredentials credentials,
                         @Value("${yueya.ai.admin-user-ids:}") Set<Long> adminIds) {
        this.db = db;
        this.credentials = credentials;
        this.adminIds = adminIds;
    }

    public boolean canManage() { return adminIds.contains(UserContext.requireUserId()); }

    private void requireAdmin() {
        if (!canManage()) throw new BizException(403, "仅管理员可以管理模型配置");
    }

    @Transactional(readOnly = true)
    public Catalog catalog() {
        requireAdmin();
        var providers = db.query("SELECT id,name,base_url,enabled FROM ai_provider ORDER BY name,id",
                DataClassRowMapper.newInstance(Provider.class));
        var models = db.query("""
                SELECT m.*, COALESCE(d.model_id=m.id,0) AS default_model
                FROM ai_model m LEFT JOIN ai_model_default d ON d.capability=m.capability
                ORDER BY m.capability,m.name,m.id
                """, DataClassRowMapper.newInstance(Model.class));
        return new Catalog(providers, models);
    }

    public List<Option> options() {
        UserContext.requireUserId();
        return db.query("SELECT m.id,m.name,p.name AS provider_name,m.capability, COALESCE(d.model_id=m.id,0) AS default_model "
                + ACTIVE + " ORDER BY p.name,m.name,m.id", DataClassRowMapper.newInstance(Option.class));
    }

    public Connection resolve(Capability capability, String id) {
        String select = "SELECT p.base_url,p.encrypted_key,m.model_code,m.protocol " + ACTIVE + " AND m.capability=? ";
        var rows = id == null
                ? db.query(select + "AND m.id=d.model_id", this::connection, capability.name())
                : db.query(select + "AND m.id=?", this::connection, capability.name(), id);
        if (rows.isEmpty() && id != null) {
            throw new BizException(409, "所选模型已不可用，请重新选择模型后重试");
        }
        return rows.isEmpty() ? null : rows.getFirst();
    }

    private Connection connection(ResultSet rs, int rowNum) throws SQLException {
        return new Connection(rs.getString("base_url"), credentials.decrypt(rs.getString("encrypted_key")),
                rs.getString("model_code"), Protocol.valueOf(rs.getString("protocol")));
    }

    // 配置写入共用固定的行锁，跨实例串行维护默认模型。
    private void beginChange() {
        requireAdmin();
        db.queryForList("SELECT capability FROM ai_model_default ORDER BY capability FOR UPDATE", String.class);
    }

    private void repairDefaults() {
        for (Capability cap : List.of(Capability.LLM, Capability.IMAGE)) {
            var ids = db.queryForList("SELECT m.id " + ACTIVE +
                    " AND m.capability=? ORDER BY COALESCE(m.id=d.model_id,0) DESC,m.name,m.id LIMIT 1",
                    String.class, cap.name());
            db.update("UPDATE ai_model_default SET model_id=? WHERE capability=?", ids.isEmpty() ? null : ids.getFirst(), cap.name());
        }
    }

    @Transactional
    public void saveProvider(String id, ProviderInput input) {
        beginChange();
        String base = input.baseUrl().trim().replaceAll("/+$", "");
        URI uri;
        try {
            uri = URI.create(base);
        } catch (IllegalArgumentException ex) {
            throw new BizException("接口地址无效");
        }
        if (!Set.of("http", "https").contains(String.valueOf(uri.getScheme())) || uri.getHost() == null
                || uri.getUserInfo() != null || uri.getQuery() != null || uri.getFragment() != null)
            throw new BizException("请填写 HTTP(S) API 基础地址");
        String key = input.apiKey() == null ? "" : input.apiKey().trim();
        if (id == null) {
            if (key.isEmpty()) throw new BizException("请输入供应商 API 密钥");
            db.update("INSERT INTO ai_provider(id,name,base_url,encrypted_key,enabled) VALUES(?,?,?,?,?)",
                    UUID.randomUUID().toString(), input.name().trim(), base, credentials.encrypt(key), input.enabled());
        } else {
            var previous = db.queryForList("SELECT base_url FROM ai_provider WHERE id=?", String.class, id);
            if (previous.isEmpty()) throw BizException.notFound("供应商");
            if (!base.equals(previous.getFirst()) && key.isEmpty()) throw new BizException("更换接口地址时请重新输入密钥");
            db.update("UPDATE ai_provider SET name=?,base_url=?,encrypted_key=COALESCE(?,encrypted_key),enabled=? WHERE id=?",
                    input.name().trim(), base, key.isEmpty() ? null : credentials.encrypt(key), input.enabled(), id);
        }
        repairDefaults();
    }

    @Transactional
    public void saveModel(String id, ModelInput input) {
        beginChange();
        var cap = input.capability();
        var protocol = input.protocol();
        boolean compatible = switch (cap) {
            case LLM -> protocol == Protocol.OPENAI;
            case IMAGE -> protocol == Protocol.OPENAI || protocol == Protocol.SILICONFLOW;
            case TTS, ASR -> protocol == Protocol.REGISTERED;
        };
        if (!compatible) throw new BizException("协议与模型能力不匹配");
        var providers = db.queryForList("SELECT enabled FROM ai_provider WHERE id=?", Boolean.class, input.providerId());
        if (providers.isEmpty()) throw BizException.notFound("供应商");
        if (input.makeDefault() && (!providers.getFirst() || !input.enabled() || protocol == Protocol.REGISTERED))
            throw new BizException("仅可将已启用的文本或生图模型设为默认");
        if (id == null) {
            id = UUID.randomUUID().toString();
            db.update("INSERT INTO ai_model(id,provider_id,name,model_code,capability,protocol,enabled) VALUES(?,?,?,?,?,?,?)",
                    id, input.providerId(), input.name().trim(), input.modelCode().trim(), cap.name(), protocol.name(), input.enabled());
        } else {
            int count = db.update("UPDATE ai_model SET provider_id=?,name=?,model_code=?,capability=?,protocol=?,enabled=? WHERE id=?",
                    input.providerId(), input.name().trim(), input.modelCode().trim(), cap.name(), protocol.name(), input.enabled(), id);
            if (count == 0) throw BizException.notFound("模型");
        }
        if (input.makeDefault()) db.update("UPDATE ai_model_default SET model_id=? WHERE capability=?", id, cap.name());
        repairDefaults();
    }

    @Transactional
    public void deleteProvider(String id) {
        beginChange();
        if (db.update("DELETE FROM ai_provider WHERE id=?", id) == 0) throw BizException.notFound("供应商");
        repairDefaults();
    }

    @Transactional
    public void deleteModel(String id) {
        beginChange();
        if (db.update("DELETE FROM ai_model WHERE id=?", id) == 0) throw BizException.notFound("模型");
        repairDefaults();
    }
}
