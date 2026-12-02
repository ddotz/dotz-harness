import { describe, expect, test } from "bun:test";
import { maskSecrets } from "../guard/block-log.ts";
import { expectQuadratic } from "./scaling.ts";

const target = (text: string) => maskSecrets(text.slice(0, 4096)).slice(0, 200);
const secretOf = (n: number) => `tok${String(n).padStart(3, "0")}Zq8Lm3Xv9Rw2Kp7`;
const survives = (masked: string, secret: string) => {
	for (let i = 0; i + 10 <= secret.length; i++) if (masked.includes(secret.slice(i, i + 10))) return true;
	return false;
};
const A = "https://api.example.com/v1/items";
const forms: ((s: string) => string)[] = [
	s => `curl -H "Authorization: Bearer ${s}" -d x ${A}`,
	s => `curl -H 'Authorization: token ${s}' -d x ${A}`,
	s => `curl -H "authorization:Bearer ${s}" -d x ${A}`,
	s => `curl -H "Authorization: Basic ${s}" -d x ${A}`,
	s => `curl -H "Authorization: Bot ${s}" -d x https://discord.com/api/v10/channels/1/messages`,
	s => `curl -H "Authorization: Splunk ${s}" -d x ${A}`,
	s => `curl -H "Authorization: ApiKey ${s}" -d x ${A}`,
	s => `curl -H "Authorization: SSWS ${s}" -d x ${A}`,
	s => `curl -H "Authorization: OAuth ${s}" -d x ${A}`,
	s => `curl -H "Authorization: Key ${s}" -d x ${A}`,
	s => `curl -H "Authorization: Token token=${s}" -d x ${A}`,
	s => `curl -H "Authorization:${s}" -d x ${A}`,
	s => `curl -H "Proxy-Authorization: Basic ${s}" -d x ${A}`,
	s => `curl -H "X-API-Key: ${s}" -d x ${A}`,
	s => `curl -H "x-api-key:${s}" -d x ${A}`,
	s => `curl -H "apikey: ${s}" -d x ${A}`,
	s => `curl -H "X-Auth-Token: ${s}" -d x ${A}`,
	s => `curl -H "PRIVATE-TOKEN: ${s}" -d x ${A}`,
	s => `curl -H "X-Vault-Token: ${s}" -d x ${A}`,
	s => `curl -H "Ocp-Apim-Subscription-Key: ${s}" -d x ${A}`,
	s => `curl -H "X-Goog-Api-Key: ${s}" -d x ${A}`,
	s => `curl -H "Cookie: session=${s}" -d x ${A}`,
	s => `curl -H "Cookie: theme=dark; session=${s}" -d x ${A}`,
	s => `curl -b "session=${s}" -d x ${A}`,
	s => `curl --cookie "sid=${s}" -d x ${A}`,
	s => `curl -H "X-Hasura-Admin-Secret: ${s}" -d x ${A}`,
	s => `curl -H "X-Shopify-Access-Token: ${s}" -d x ${A}`,
	s => `curl -H "Api-Token: ${s}" -d x ${A}`,
	s => `curl -H "X-Access-Key: ${s}" -d x ${A}`,
	s => `curl -u admin:${s} -d x ${A}`,
	s => `curl -u 'admin:${s}' -d x ${A}`,
	s => `curl -u "admin:${s}" -d x ${A}`,
	s => `curl --user admin:${s} -d x ${A}`,
	s => `curl --user=admin:${s} -d x ${A}`,
	s => `curl -uadmin:${s} -d x ${A}`,
	s => `curl ${A} -u ${s}: -d amount=100`,
	s => `curl -u ${s}:x-oauth-basic -d x ${A}`,
	s => `curl -d x https://admin:${s}@api.example.com/v1`,
	s => `curl -d x https://${s}@api.example.com/v1`,
	s => `curl -d x "${A}?api_key=${s}"`,
	s => `curl -d x "${A}?apikey=${s}"`,
	s => `curl -d x "${A}?access_token=${s}"`,
	s => `curl -d x "${A}?token=${s}"`,
	s => `curl -d x "${A}?key=${s}"`,
	s => `curl -d x "${A}?client_secret=${s}"`,
	s => `curl -d x "${A}?auth=${s}"`,
	s => `curl -d x "${A}?sig=${s}"`,
	s => `curl -d x "${A}?X-Amz-Signature=${s}"`,
	s => `curl -d x "${A}?password=${s}"`,
	s => `curl -X POST https://hooks.slack.com/services/T0001/B0001/${s} -d '{"text":"deployed"}'`,
	s => `curl -X POST https://discord.com/api/webhooks/123456/${s} -d '{"content":"hi"}'`,
	s => `curl -X POST "https://api.telegram.org/bot123456:${s}/sendMessage" -d chat_id=1 -d text=hi`,
	s => `curl -d '{"token":"${s}"}' ${A}`,
	s => `curl -d '{"api_key":"${s}"}' ${A}`,
	s => `curl -d '{"apiKey":"${s}"}' ${A}`,
	s => `curl -d '{"access_token":"${s}"}' ${A}`,
	s => `curl -d '{"password":"${s}"}' ${A}`,
	s => `curl -d '{"client_secret":"${s}"}' ${A}`,
	s => `curl -d '{"private_key":"${s}"}' ${A}`,
	s => `curl -d '{"refresh_token": "${s}"}' ${A}`,
	s => `curl -d "password=${s}&user=a" ${A}`,
	s => `curl -d "user=a&password=${s}" ${A}`,
	s => `curl --data-urlencode "token=${s}" ${A}`,
	s => `curl -F "token=${s}" ${A}`,
	s => `curl -d "client_secret=${s}&grant_type=client_credentials" ${A}`,
	s => `curl -d "grant_type=client_credentials&client_secret=${s}" ${A}`,
	s => `curl -d "refresh_token=${s}" ${A}`,
	s => `curl --oauth2-bearer ${s} -d x ${A}`,
	s => `curl --oauth2-bearer "${s}" -d x ${A}`,
	s => `curl -sS --retry 3 --max-time 20 -H 'Content-Type: application/json' -H 'Accept: application/json' -X POST ${A}/batch?dry=false -H "Authorization: Bearer ${s}"`,
	s => `curl -sS --retry 3 --max-time 20 -H 'Content-Type: application/json' -H 'Accept: application/json' -H 'X-Request-Id: 12345678' -X POST ${A}/batch -d @payload.json -u ops:${s}`,
	s => `GITHUB_TOKEN=${s} gh pr create --fill`,
	s => `GH_TOKEN="${s}" gh pr merge 1 --squash`,
	s => `export NPM_TOKEN=${s} && npm publish`,
	s => `NODE_AUTH_TOKEN=${s} npm publish --access public`,
	s => `npm publish --//registry.npmjs.org/:_authToken=${s}`,
	s => `npm config set //registry.npmjs.org/:_authToken=${s} && npm publish`,
	s => `echo "//registry.npmjs.org/:_authToken=${s}" > .npmrc && npm publish`,
	s => `bun publish --token ${s}`,
	s => `gh auth login --with-token <<< ${s} && gh pr create --fill`,
	s => `echo ${s} | gh auth login --with-token && gh pr create --fill`,
	s => `git push https://x-access-token:${s}@github.com/o/r.git HEAD:main`,
	s => `git push https://${s}@github.com/o/r.git main`,
	s => `git -c http.extraHeader="Authorization: Bearer ${s}" push origin main`,
	s => `git -c http.extraHeader="AUTHORIZATION: basic ${s}" push origin main`,
	s => `sshpass -p '${s}' ssh deploy@prod.example.com uptime`,
	s => `sshpass -p${s} scp build.tgz deploy@prod.example.com:/srv/`,
	s => `docker login -u ci -p ${s} registry.example.com && docker push registry.example.com/app`,
	s => `mysql -uroot -p${s} -h db.example.com -e 'select 1'`,
	s => `PGPASSWORD=${s} psql -h db.example.com -c 'select 1'`,
	s => `redis-cli -a ${s} -h cache.example.com ping`,
	s => `wrangler secret put API_KEY <<< ${s} && wrangler deploy`,
	s => `export OPENAI_API_KEY=${s}; curl -d x ${A}`,
	s => `export STRIPE_KEY=${s}; curl -d x ${A}`,
	s => `export SLACK_WEBHOOK=https://hooks.slack.com/services/T0/B0/${s}; curl -d x "$SLACK_WEBHOOK"`,
	s => `export token=${s}; curl -d x ${A}`,
	s => `DB_PASS=${s} ./deploy.sh && git push`,
	s => `export AWS_SECRET_ACCESS_KEY=${s}; aws s3 cp f s3://b/`,
	s => `aws configure set aws_secret_access_key ${s} && aws s3 cp f s3://b/`,
	s => `wget --header="Authorization: Bearer ${s}" --post-data x ${A}`,
	s => `http POST ${A} Authorization:"Bearer ${s}"`,
	s => `ssh deploy@prod.example.com "TOKEN=${s} ./run.sh"`,
	s => `curl -H "Authorization: Bearer ${s}" -H "X-Trace: 1" -d x ${A}`,
];

const benign = [
	"git push origin main",
	"curl -u admin https://x.example",
	"sudo -u deploy make deploy",
	"ssh git@github.com",
	"git commit -m 'fix token validation'",
	"curl -H 'Content-Type: application/json' https://x.example",
	"git clone https://github.com/o/r.git",
	"git checkout -b feature/login",
	"git push -u origin main",
	"ssh -p 2222 deploy@host uptime",
	"docker run -u 1000 alpine id",
	"curl -X POST -H 'Accept: application/json' -d '{\"a\":1}' http://localhost:3000/x",
	"gh pr create --title 'Add author field' --body 'author: me'",
	"gh auth login --with-token && gh pr create --fill",
	"gh auth login --with-token",
	"mysql -p -h db",
	"mysql -h db -P 3306 -u root",
	"rsync -av src/ host:/dst/",
	"git log --author=bob --oneline",
	"npm publish --access public",
	"bun test -t 'password strength'",
	"cat harness/worker-env.sh",
	"make deploy KEY_FILE=deploy.pem",
	"curl -b cookies.txt http://localhost:3000/",
	"docker login registry.example.com",
	"aws s3 cp f s3://b/",
	"redis-cli -h cache ping",
	"ls -la /tmp/x",
];

const masked: [string, string][] = [
	["curl -H 'Authorization: Bearer abc123def456' https://x.example", "abc123def456"],
	['curl -H "Authorization: token ghp_abcdefghijklmnopqrstuvwxyz0123" https://x.example', "ghp_abcdefghijklmnopqrstuvwxyz0123"],
	["curl -H 'X-Auth-Token: s3cr3tvalue' https://x.example", "s3cr3tvalue"],
	["curl https://deploy:hunter2@host.example/x", "hunter2"],
	["git clone https://ghp_abcdefghijklmnopqrstu@github.com/o/r.git", "ghp_abcdefghijklmnopqrstu"],
	["mysql --password=hunter2 -h db", "hunter2"],
	["mysql --password 'hunter 2' -h db", "hunter 2"],
	["curl -u admin:hunter2 https://x.example", "hunter2"],
	["curl --user admin:hunter2 https://x.example", "hunter2"],
	["GH_TOKEN=ghp_abcdefghijklmnop make deploy", "ghp_abcdefghijklmnop"],
	["curl 'https://x.example/api?token=hunter2&a=1'", "hunter2"],
	['curl -d \'{"Authorization": "Bearer abc123def456"}\' https://x.example', "abc123def456"],
	["curl --oauth2-bearer abc123def456 https://x.example", "abc123def456"],
	["curl -H 'Authorization: Bot abc123def456' https://x.example", "abc123def456"],
	["curl -H 'Cookie: theme=dark; session=abc123def456' https://x.example", "abc123def456"],
	["curl -b 'session=abc123def456' https://x.example", "abc123def456"],
	["curl -u 'admin:abc123def456' https://x.example", "abc123def456"],
	["curl -u abc123def456: https://x.example", "abc123def456"],
	["curl https://hooks.slack.com/services/T0001/B0001/abc123def456", "abc123def456"],
	["curl -d 'user=a&password=abc123def456' https://x.example", "abc123def456"],
	["curl -d '{\"api_key\":\"abc123def456\"}' https://x.example", "abc123def456"],
	["npm config set //registry.npmjs.org/:_authToken=abc123def456", "abc123def456"],
	["sshpass -p abc123def456 ssh host", "abc123def456"],
	["mysql -uroot -pabc123def456 db", "abc123def456"],
	["DB_PASS=abc123def456 ./run.sh", "abc123def456"],
	["curl -su admin:S3CR3Tpass -X POST https://api.example.com/x", "S3CR3Tpass"],
	["wrangler deploy --var API_KEY:S3CR3Tvalue", "S3CR3Tvalue"],
	["git push https://oauth2:S3CR3Tglpat@gitlab.example.com/o/r.git main", "S3CR3Tglpat"],
];

describe("maskSecrets", () => {
	test("none of 103 credential forms survives in the logged target", () => {
		expect(forms.length).toBe(103);
		const leaked = forms.map((make, i) => ({ i, masked: target(make(secretOf(i))) })).filter(({ i, masked }) => survives(masked, secretOf(i)));
		expect(leaked).toEqual([]);
	});

	test("a secret behind a long prefix is masked whole before the 200 char cut, never cut in two", () => {
		const secret = secretOf(7);
		const logged = target(`curl -H "Authorization: Bearer ${secret}" ${"x".repeat(150)}`);
		expect(survives(logged, secret)).toBe(false);
		expect(survives(target(`${"x".repeat(170)} --password ${secret}`), secret)).toBe(false);
	});

	test("benign commands come out byte-identical", () => {
		expect(benign.length).toBe(28);
		for (const text of benign) expect(maskSecrets(text)).toBe(text);
	});

	test("each credential is replaced by ***", () => {
		for (const [text, secret] of masked) {
			const out = maskSecrets(text);
			expect(out).not.toContain(secret);
			expect(out).toContain("***");
		}
	});

	test("long adversarial inputs grow in cost no faster than quadratically with their length", () => {
		const inputs: [string, number][] = [["a-", 2048], ["token=", 680], ["Authorization: ", 270], ["mysql ", 680], ["https://", 500], ["-u ", 1300], ["' ", 2000], ["--with-token ", 300], ["sshpass -p ", 300], ["aws configure set ", 200]];
		for (const [unit, count] of inputs) expectQuadratic(size => unit.repeat(size), maskSecrets, count);
	});
});
