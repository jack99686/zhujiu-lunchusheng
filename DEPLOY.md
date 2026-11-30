# 部署到 Render（免费版）

这个版本不需要数据库，服务器把牌局放在内存里；部署到 Render 后，所有人直连 Render，不再经过你家宽带和 serveo 隧道。

## 你需要准备

1. 一个 GitHub 账号（免费）
2. 一个 Render 账号（用 GitHub 登录即可，免费）

## 第一步：把代码传到 GitHub

1. 打开 https://github.com/new
2. Repository name 填 `zhujiu-lunchusheng`，选 **Private** 或 Public 都行
3. 点 **Create repository**
4. 在仓库页面点 **Add file → Upload files**
5. 打开本机的 `deploy` 文件夹，**全选里面的内容**（不是选 deploy 文件夹本身），拖进上传区
6. 等文件传完，点 **Commit changes**

上传内容大约 7MB，主要是卡牌图片，正常几十秒到几分钟。

## 第二步：在 Render 部署

1. 打开 https://dashboard.render.com
2. 用 GitHub 登录
3. 点 **New → Blueprint**
4. 选择刚创建的仓库，Render 会读取仓库里的 `render.yaml`
5. 点 **Apply / Deploy**
6. 等状态变成 **Live**，页面顶部会给你一个地址，形如：
   `https://zhujiu-lunchusheng.onrender.com`

这个地址就是给所有人用的正式地址。

## 第三步：测试

1. 房主打开 Render 地址，建房
2. 其他人打开同一个地址，输房间号加入
3. 先确认能正常出牌、翻牌、反制

## 免费版的注意事项

- **15 分钟没人访问会休眠**：休眠后房间会丢，下次打开要等 30～60 秒冷启动
- 对局进行中有人连着，一般不会休眠；两局之间容易睡
- Render 重启或重新部署会清空内存里的房间，这是正常的
- 选的是 Singapore 区域，国内延迟通常比 serveo 隧道稳定
- 免费实例 512MB 内存，4～6 人文字牌局够用

## 想防止休眠

可以注册 UptimeRobot（免费），添加一个 HTTP 监控：

- URL：`https://你的地址.onrender.com/api/health`
- 间隔：5 分钟

这样实例会一直醒着，但会消耗 Render 每月的免费时长（约 750 小时）。

## 退回本地

Render 部署不影响本地。断网或不想用了，直接继续在本机跑：

```
node server.js
```

然后打开 `http://127.0.0.1:3210`。

## 常见问题

**部署失败，提示找不到 start command**
确认仓库根目录有 `package.json`，且 `start` 脚本是 `node server.js`。

**打开很慢**
免费实例在冷启动，等 30～60 秒；之后会正常。

**房间突然没了**
Render 重启/休眠导致内存清空，重新建房即可。
