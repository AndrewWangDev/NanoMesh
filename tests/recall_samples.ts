import type { MultiRoundIntentAssetOptions } from "../src/orchestration/intent";
import type { CommitNode, Modality } from "../src/orchestration/types";

// Synthetic histories. The first field is the real branch within the fixture.
// The last field, if present, is the original prompt of a generated image.
type Row = [string, string, Modality, string, string?];
export type Label = [string, string, number[], string]; // id, query, 1-based relevant rows, category
const design: Row[] = [
  ["flat", "IMG_1280.jpg", "image", "南向起居室落地窗旁的承重柱和暖气片"],
  ["flat", "memo.m4a", "audio", "业主口述，想用原木色和亚麻，不考虑亮面大理石"],
  ["flat", "Q1_final.csv", "text_doc", "施工报价含拆除、木工、水电改造，合计四万五"],
  ["cats", "out4.png", "image", "AI生成 image", "做一只戴耳机的三花猫头像，霓虹夜景"],
  ["flat", "out5.png", "image", "AI生成 image", "画一张日式玄关换鞋凳与嵌入式鞋柜效果图"],
  ["music", "draft.png", "image", "海边露天演出，蓝黄配色，左下是购票码"],
  ["music", "clip.mp3", "audio", "鼓手试音，有明显的底噪和回声"],
  ["music", "contract.pdf", "text_doc", "乐队取消演出须提前两周通知，违约金百分之十"],
  ["flat", "IMG_4518.jpg", "image", "卫生间排水管和淋浴隔断位置"],
  ["cats", "out10.png", "image", "AI生成 image", "橘猫坐在飞船里，复古科幻插画"],
  ["music", "draft.png", "image", "冬季室内音乐会，酒红色背景，大提琴独奏"],
  ["flat", "Q2_final.csv", "text_doc", "变更后施工报价包含拆除与木作，追加窗帘款"],
  ["cats", "IMG_5090.jpg", "image", "宠物饮水机清洗示意"],
  ["music", "notes.md", "text_doc", "志愿者分为场务、检票、引导三组"],
  ["flat", "memo.m4a", "audio", "监理提醒施工电梯周末停用"],
  ["music", "out16.png", "image", "AI生成 image", "户外摇滚音乐节的黑白票根"],
  ["music", "parking.csv", "text_doc", "演出场地附近停车收费标准"],
  ["music", "recording.wav", "audio", "主持人开场白和抽奖环节安排"],
  ["music", "crop.jpg", "image", "黑色舞台灯光布置图"],
  ["music", "out20.png", "image", "AI生成 image", "乐队巡演大巴车身涂装，几何渐变"]
];
const field: Row[] = [
  ["field", "DSC001.jpg", "image", "幼年海龟爬向海面，沙滩上留下足迹"],
  ["field", "night.wav", "audio", "夜间采集的蛙鸣，伴有微弱流水声"],
  ["office", "packing.pdf", "text_doc", "低温运输的保温箱须贴防倒置标识"],
  ["field", "DSC004.jpg", "image", "河口红树林的根系，远处有白鹭"],
  ["office", "output5.png", "image", "AI生成 image", "用极简线条画鲸鱼尾巴，作为海洋公益机构标志"],
  ["office", "shipment_04.csv", "text_doc", "第四批设备海运费用与报关时间"],
  ["field", "radio.ogg", "audio", "领队说潮位上涨，所有人撤回营地"],
  ["office", "permits.docx", "text_doc", "自然保护区进入申请和审批期限"],
  ["field", "survey.csv", "text_doc", "各样方盐度、溶解氧和水温记录"],
  ["field", "DSC010.jpg", "image", "珊瑚礁白化区的水下特写"],
  ["office", "output11.png", "image", "AI生成 image", "珊瑚修复活动招募传单"],
  ["field", "log.md", "text_doc", "防水相机挂绳断裂，备用电池不足"],
  ["office", "brief.wav", "audio", "组长介绍下季度招聘计划"],
  ["field", "shore.jpg", "image", "退潮后滩涂出现的塑料碎片"],
  ["office", "shipment_05.csv", "text_doc", "第五批设备的报关时间与运费"],
  ["field", "pilot.wav", "audio", "船长说大雾能见度低，延迟出港"],
  ["office", "budget.xlsx", "text_doc", "年度设备采购预算，含无人机和声呐"],
  ["office", "sample.png", "image", "工作服图案样稿，袖口有编号"],
  ["field", "route.jpg", "image", "码头到采样点之间的航线图"],
  ["office", "report.pdf", "text_doc", "志愿者培训出席名单"],
  ...[
    "桌面绿植",
    "机场行李",
    "工牌",
    "笔记本电脑",
    "仓库货架",
    "抽屉标签",
    "工具箱",
    "办公室门牌",
    "包装纸箱",
    "充电线"
  ].map((x, i): Row => ["office", "desk" + i + ".jpg", "image", x]),
  ...[
    "打印机故障",
    "会议改期",
    "考勤说明",
    "网络中断",
    "更换门锁",
    "食堂开放时间",
    "工位调整",
    "试用期反馈",
    "电费分摊",
    "快递到达"
  ].map((x, i): Row => ["office", "msg" + i + ".mp3", "audio", x]),
  ...[
    "文具入库",
    "财务制度",
    "报销交通费",
    "工牌遗失登记",
    "仓库租金",
    "电话清单",
    "消防演练",
    "饮用水订购",
    "会议室预订",
    "值日排班"
  ].map((x, i): Row => ["office", "admin" + i + ".pdf", "text_doc", x])
];

const travel: Row[] = [
  ["trip", "IMG_017.jpeg", "image", "雪山脚下的湖面倒映着一座红色木屋"],
  ["trip", "tickets.pdf", "text_doc", "出发日早晨七点十分乘机场快线，同日转乘国际航班"],
  ["trip", "voice.m4a", "audio", "旅店老板留言，抵达晚了可自行输入密码取钥匙"],
  ["trip", "IMG_021.jpeg", "image", "山顶步道结冰，木栈道入口竖着封闭告示"],
  ["trip", "a5.png", "image", "AI生成 image", "给旅行相册画一幅水彩封面，湖边红色小屋"],
  ["cook", "voice.m4a", "audio", "厨师讲解糖浆熬到琥珀色后加稀奶油"],
  ["cook", "bake.md", "text_doc", "戚风蛋糕的烘烤温度与倒扣晾凉时间"],
  ["trip", "bookings.csv", "text_doc", "山谷酒店双人房预付款和退款政策"],
  ["trip", "IMG_030.jpeg", "image", "火车站行李寄存柜的费率和营业时间"],
  ["cook", "a10.png", "image", "AI生成 image", "焦糖布丁的菜单海报，黑底金色字"],
  ["trip", "voice.m4a", "audio", "登山向导说晴天也需要带防滑鞋套"],
  ["cook", "notes.pdf", "text_doc", "新鲜鸡蛋和低筋粉批发单价"],
  ["trip", "expenses.csv", "text_doc", "机票、轨道交通和旅馆实际结算费用"],
  ["cook", "menu_v1.pdf", "text_doc", "开业第一期菜单，包含抹茶千层"],
  ["cook", "menu_v2.pdf", "text_doc", "第二版甜品单，新加芒果糯米饭"],
  ["cook", "img.png", "image", "不锈钢操作台与烤箱的摆放距离"],
  ["trip", "img.png", "image", "红色木屋后方有两棵松树"],
  ["cook", "a18.png", "image", "AI生成 image", "甜品店开业邀请函，淡紫色花瓣"],
  ["cook", "talk.wav", "audio", "供应商讨论每日配送牛奶和黄油的时间"],
  ["cook", "schedule.pdf", "text_doc", "后厨人员的轮休时间和排班"],
  ["cook", "cakes.jpeg", "image", "奶油蛋糕切面的草莓夹心"],
  ["cook", "a22.png", "image", "AI生成 image", "围裙上的店名刺绣图案，用橙色和海军蓝"],
  ["cook", "seats.csv", "text_doc", "店面座位总量与各桌可容纳人数"],
  ["cook", "order.wav", "audio", "顾客预订周日下午茶，要求不含坚果"]
];
export function history(
  name: "design" | "field" | "travel",
  n?: number
): MultiRoundIntentAssetOptions {
  const rows = (name === "design" ? design : name === "field" ? field : travel).slice(0, n);
  const commits: Record<string, CommitNode> = {};
  const sessionAssetLedger = rows.map(
    ([branch_id, filename, modality, summary_snippet, prompt], i) => {
      const r = i + 1,
        asset_id = "a" + r,
        id = "c" + r;
      commits[id] = {
        commit_id: id,
        parents: [],
        branch_id,
        round_index: r,
        timestamp: r,
        revision: 1,
        intent_op: null,
        user_prompt: prompt || "",
        output_summary: "",
        evidence_source_branches: [],
        mounted_assets: [],
        introduced_asset_ids: prompt ? [] : [asset_id],
        generated_asset_ids: prompt ? [asset_id] : []
      };
      return {
        asset_id,
        filename,
        modality,
        branch_id,
        summary_snippet,
        origin: prompt ? ("generated" as const) : ("upload" as const),
        introduced_commit_id: id,
        introduced_round: r
      };
    }
  );
  const activeBranchId = rows.at(-1)?.[0] || "main";
  return {
    activeBranchId,
    sessionAssetLedger,
    sessionCommits: commits,
    branchCatalog: [...new Set(rows.map((r) => r[0]))].map((branch_id) => ({
      branch_id,
      is_active: branch_id === activeBranchId
    }))
  };
}

export const samples: Record<"design" | "field" | "travel", Label[]> = {
  design: [
    ["D01", "最初客厅里靠窗那个立柱旁边有什么？", [1], "semantic"],
    ["D02", "客户亲口说不喜欢哪种石材？", [2], "semantic"],
    ["D03", "Q1_final.csv 的总金额是多少？", [3], "filename"],
    ["D04", "把那只头戴耳机的小花猫换成白色背景", [4], "generated"],
    ["D05", "Show me the entryway shoe storage rendering again.", [5], "generated"],
    [
      "D06",
      "Which side is the ticket QR code on in the seaside concert poster?",
      [6],
      "cross-language"
    ],
    ["D07", "检查试音里鼓声之后的杂音", [7], "semantic"],
    ["D08", "What are the penalties for cancelling the gig?", [8], "cross-language"],
    ["D09", "比较装修变更前后两份报价表", [3, 12], "multi"],
    ["D10", "对比冬季和海边两张演出宣传稿", [6, 11], "multi"],
    ["D11", "拿业主喜欢的材料对照玄关的设计", [2, 5], "multi"],
    ["D12", "再给刚才那辆车加个乐队名字", [20], "recent"],
    ["D13", "请分析最后一次主持串词里的活动安排", [18], "recent"],
    ["D14", "把之前的飞船猫和霓虹猫放到一起", [4, 10], "multi"],
    ["D15", "从第一张图找出暖气片的位置", [1], "ordinal"],
    ["D16", "把刚刚生成的那个再改一版", [20], "recent"],
    ["D17", "解释程序设计的意图，不用之前的材料", [], "none"],
    ["D18", "不要用之前的图片，另写一份通知", [], "none"]
  ],
  field: [
    ["F01", "Find the hatchling reaching the ocean.", [1], "cross-language"],
    ["F02", "想再听一遍两栖动物的叫声", [2], "semantic"],
    ["F03", "冷链包装有什么特殊标注要求？", [3], "semantic"],
    ["F04", "Show me the mangrove roots in the estuary.", [4], "cross-language"],
    ["F05", "改一下鲸尾公益组织的徽标", [5], "generated"],
    ["F06", "以 shipment_04.csv 为准", [6], "filename"],
    ["F07", "哪段通讯里提到因为涨潮而撤离？", [7], "semantic"],
    ["F08", "回到 permits.docx 核对提交时间", [8], "filename"],
    ["F09", "Which file tracks water quality measurements?", [9], "cross-language"],
    ["F10", "把白化的珊瑚照片和修复活动的宣传单放在一起", [10, 11], "multi"],
    ["F11", "对比第四批与第五批货物的清关日期", [6, 15], "multi"],
    ["F12", "把船长和领队关于出海安全的两条语音整理到一起", [7, 16], "multi"],
    ["F13", "从现场日志查一下摄影器材出了什么问题", [12], "semantic"],
    ["F14", "去看最早那张照片", [1], "ordinal"],
    ["F15", "就刚才最后发的那份，还是用原文件", [50], "recent"],
    ["F16", "把工牌的照片跟遗失登记放到一起", [23, 44], "multi"],
    ["F17", "听起来不错，继续上面的文字总结", [], "none"],
    ["F18", "新话题，帮忙设计一个登录界面", [], "none"]
  ],
  travel: [
    ["T01", "How can I check in after hours?", [3], "cross-language"],
    ["T02", "结合之前那张结冰的路和向导的提醒做个安全清单", [4, 11], "multi"],
    ["T03", "木屋背后的是什么树？", [17], "semantic"],
    ["T04", "对照湖中倒影的原片跟画出来的相册封面", [1, 5], "multi"],
    ["T05", "那罐焦糖是变什么颜色才放奶制品？从那段教学里找", [6], "semantic"],
    ["T06", "tickets.pdf 里建议几点走？", [2], "filename"],
    ["T07", "How much does it cost to leave a suitcase at the station?", [9], "cross-language"],
    ["T08", "调整那张金字黑背景的布丁广告", [10], "generated"],
    ["T09", "拿原来的预付订房表和最终支出表核一下差额", [8, 13], "multi"],
    ["T10", "比较 menu_v1.pdf 与 menu_v2.pdf", [14, 15], "multi"],
    ["T11", "翻译一下那张淡紫色开业请帖", [18], "generated"],
    ["T12", "刚才最后那段说了什么忌口？", [24], "recent"],
    ["T13", "找回我第一次发的照片", [1], "ordinal"],
    ["T14", "最近一次做出来的图案换个色", [22], "recent"],
    ["T15", "Is it safe to remove the sponge from its tin right away?", [7], "cross-language"],
    ["T16", "根据供应商的到货时间和人员的轮班计划做交接安排", [19, 20], "multi"],
    ["T17", "不要参考旧图，写一首短诗", [], "none"],
    ["T18", "继续刚才的总结，缩成两句话", [], "none"]
  ]
};
