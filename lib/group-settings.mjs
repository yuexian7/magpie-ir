// Derived from Magpie native Routing editor; names, order and controls are native.
// Excludes Patterns, Rules, Review, Accounts and member order by user request.
export const GROUP_SETTINGS = [
  {
    "key": "name",
    "label": "名称",
    "type": "text"
  },
  {
    "key": "note",
    "label": "备注",
    "type": "text"
  },
  {
    "key": "id",
    "label": "ID",
    "type": "id-suffix"
  },
  {
    "key": "listedAs",
    "label": "列为",
    "type": "text"
  },
  {
    "key": "unlists",
    "label": "模型列表",
    "type": "segments",
    "choices": [
      {
        "value": false,
        "label": "也列出成员模型"
      },
      {
        "value": true,
        "label": "只列出本组"
      }
    ]
  },
  {
    "key": "routing",
    "label": "路由",
    "type": "segments",
    "choices": [
      {
        "value": "",
        "label": "额度优先"
      },
      {
        "value": "order",
        "label": "按顺序"
      },
      {
        "value": "drain",
        "label": "用完再换"
      },
      {
        "value": "pace-drain",
        "label": "到期前逐个用完"
      },
      {
        "value": "rotate",
        "label": "轮流"
      },
      {
        "value": "usage",
        "label": "用量少的优先"
      },
      {
        "value": "pace",
        "label": "到期前用完"
      },
      {
        "value": "free",
        "label": "免费优先"
      },
      {
        "value": "fast",
        "label": "速度优先"
      },
      {
        "value": "cheap",
        "label": "最便宜优先"
      },
      {
        "value": "expiring",
        "label": "免费额度先到期先用"
      },
      {
        "value": "free-cheap",
        "label": "先免费，再最便宜"
      },
      {
        "value": "fit",
        "label": "小上下文优先"
      },
      {
        "value": "weight",
        "label": "按权重"
      },
      {
        "value": "manual",
        "label": "手动"
      }
    ]
  },
  {
    "key": "sinkMode",
    "label": "被限流时",
    "type": "segments",
    "choices": [
      {
        "value": "def",
        "label": "默认"
      },
      {
        "value": "",
        "label": "保持原位"
      },
      {
        "value": "sink",
        "label": "排到最后"
      }
    ]
  },
  {
    "key": "firstToken",
    "label": "迟迟不出字",
    "type": "first-token",
    "choices": [
      {
        "value": 0,
        "label": "默认"
      },
      {
        "value": -1,
        "label": "一直等"
      },
      {
        "value": 30,
        "label": "30 秒"
      },
      {
        "value": 60,
        "label": "1 分钟"
      },
      {
        "value": 120,
        "label": "2 分钟"
      },
      {
        "value": "custom",
        "label": "自定义"
      }
    ]
  },
  {
    "key": "patience",
    "label": "成员全都忙",
    "type": "segments",
    "choices": [
      {
        "value": 0,
        "label": "默认"
      },
      {
        "value": -1,
        "label": "关闭"
      },
      {
        "value": 60,
        "label": "1 分钟"
      },
      {
        "value": 120,
        "label": "2 分钟"
      },
      {
        "value": 240,
        "label": "4 分钟"
      }
    ]
  },
  {
    "key": "context",
    "label": "上下文窗口",
    "type": "context",
    "choices": [
      { "value": 0, "label": "最大模型的" },
      { "value": -1, "label": "最小模型的" },
      { "value": "custom", "label": "自定义" }
    ]
  },
  {
    "key": "compact",
    "label": "压缩阈值",
    "type": "number"
  },
  {
    "key": "output",
    "label": "最大输出",
    "type": "number"
  },
  {
    "key": "affinity",
    "label": "会话保持",
    "type": "segments",
    "choices": [
      {
        "value": "",
        "label": "自动"
      },
      {
        "value": "session",
        "label": "整个会话"
      },
      {
        "value": "turn",
        "label": "一轮之内"
      },
      {
        "value": "off",
        "label": "关闭"
      },
      {
        "value": "strict",
        "label": "严格"
      }
    ]
  },
  {
    "key": "noReroute",
    "label": "原账号不在时",
    "type": "segments",
    "choices": [
      {
        "value": false,
        "label": "重新路由"
      },
      {
        "value": true,
        "label": "报错"
      }
    ]
  },
  {
    "key": "effort",
    "label": "推理强度",
    "type": "segments",
    "choices": [
      {
        "value": "",
        "label": "按 agent"
      },
      {
        "value": "auto",
        "label": "每轮判断"
      }
    ]
  },
  {
    "key": "levels",
    "label": "推理档位",
    "type": "multi",
    "choices": [
      {
        "value": "none",
        "label": "none"
      },
      {
        "value": "minimal",
        "label": "minimal"
      },
      {
        "value": "low",
        "label": "low"
      },
      {
        "value": "medium",
        "label": "medium"
      },
      {
        "value": "high",
        "label": "high"
      },
      {
        "value": "xhigh",
        "label": "xhigh"
      },
      {
        "value": "max",
        "label": "max"
      }
    ]
  },
  {
    "key": "speed",
    "label": "速度",
    "type": "segments",
    "choices": [
      {
        "value": "",
        "label": "按 agent"
      },
      {
        "value": "priority",
        "label": "快速"
      },
      {
        "value": "ultrafast",
        "label": "极速"
      }
    ]
  }
];
