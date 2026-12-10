//! Handlebars and MJML template provider bonds.

use std::{
    io::{self, Write},
    sync::{
        Arc, RwLock,
        atomic::{AtomicU64, Ordering},
    },
};

use handlebars::{
    Context, Handlebars, Helper, HelperDef, RenderContext, RenderError, ScopedJson, Template,
    template::{Parameter, TemplateElement},
};
use molecule_api::templating::{
    CompiledTemplate, RenderOptions, Result, TemplateData, TemplateError, TemplateHelper,
    TemplateProvider,
};
use serde_json::Value;

const INTERNAL_TEMPLATE: &str = "\0molecule-template";
const MAX_SOURCE: usize = 1024 * 1024;
const MAX_RENDER: usize = 8 * 1024 * 1024;
const MAX_TEMPLATE_ELEMENTS: usize = 100_000;
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

struct HelperAdapter(TemplateHelper);

impl HelperDef for HelperAdapter {
    fn call_inner<'reg: 'rc, 'rc>(
        &self,
        helper: &Helper<'rc>,
        _: &'reg Handlebars<'reg>,
        _: &'rc Context,
        _: &mut RenderContext<'reg, 'rc>,
    ) -> std::result::Result<ScopedJson<'rc>, RenderError> {
        let args = helper
            .params()
            .iter()
            .map(|arg| arg.value().clone())
            .collect::<Vec<_>>();
        Ok(ScopedJson::Derived(Value::String(self.0(&args))))
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ValidationLevel {
    Strict,
    #[default]
    Soft,
    Skip,
}

#[derive(Clone, Copy)]
enum Format {
    Html,
    Mjml(ValidationLevel),
}

struct Parsed {
    owner: Arc<()>,
    parsed: Template,
}

pub struct Templates {
    engine: RwLock<Handlebars<'static>>,
    owner: Arc<()>,
    escape: bool,
    format: Format,
}

impl Templates {
    pub fn handlebars(escape: bool) -> Self {
        Self::new(escape, Format::Html)
    }

    /// Initialize a Handlebars provider with its default escape policy and shared bindings.
    pub fn handlebars_with_options(options: &RenderOptions) -> Result<Self> {
        let mut provider = Self::handlebars(options.escape.unwrap_or(true));
        configure(
            provider
                .engine
                .get_mut()
                .map_err(|_| TemplateError::Unavailable)?,
            options,
        )?;
        Ok(provider)
    }

    pub fn mjml(validation: ValidationLevel) -> Self {
        Self::new(true, Format::Mjml(validation))
    }

    fn new(escape: bool, format: Format) -> Self {
        Self {
            engine: RwLock::new(Handlebars::new()),
            owner: Arc::new(()),
            escape,
            format,
        }
    }

    fn parsed(source: &str) -> Result<Template> {
        if source.len() > MAX_SOURCE {
            return Err(TemplateError::TooLarge);
        }
        Template::compile(source).map_err(|_| TemplateError::Invalid)
    }

    fn render_template(
        &self,
        parsed: Template,
        data: &TemplateData,
        options: &RenderOptions,
    ) -> Result<String> {
        let mut engine = self
            .engine
            .read()
            .map_err(|_| TemplateError::Unavailable)?
            .clone();
        let escape = options.escape.unwrap_or(self.escape);
        if !escape {
            engine.register_escape_fn(handlebars::no_escape);
        }
        configure(&mut engine, options)?;
        validate_partials(&parsed, &engine)?;
        engine.register_template(INTERNAL_TEMPLATE, parsed);
        let mut rendered = BoundedOutput::default();
        let result = engine.render_to_write(INTERNAL_TEMPLATE, data, &mut rendered);
        if rendered.exceeded {
            return Err(TemplateError::TooLarge);
        }
        result.map_err(|_| TemplateError::Invalid)?;
        let html = String::from_utf8(rendered.bytes).map_err(|_| TemplateError::Unavailable)?;
        match self.format {
            Format::Html => Ok(html),
            Format::Mjml(validation) => render_mjml(html, validation),
        }
    }
}

impl TemplateProvider for Templates {
    fn render(&self, source: &str, data: &TemplateData, options: &RenderOptions) -> Result<String> {
        self.render_template(Self::parsed(source)?, data, options)
    }

    fn compile(&self, source: &str) -> Result<CompiledTemplate> {
        let prefix = match self.format {
            Format::Html => "hbs",
            Format::Mjml(_) => "mjml",
        };
        let parsed = Self::parsed(source)?;
        Ok(CompiledTemplate::new(
            format!("{prefix}-{}", NEXT_ID.fetch_add(1, Ordering::Relaxed)),
            source,
            Parsed {
                owner: self.owner.clone(),
                parsed,
            },
        ))
    }

    fn render_compiled(&self, template: &CompiledTemplate, data: &TemplateData) -> Result<String> {
        let state = template
            .state::<Parsed>()
            .filter(|parsed| Arc::ptr_eq(&self.owner, &parsed.owner))
            .ok_or(TemplateError::MismatchedProvider)?;
        self.render_template(state.parsed.clone(), data, &RenderOptions::default())
    }

    fn register_helper(&self, name: &str, helper: TemplateHelper) -> Result<()> {
        check_name(name)?;
        self.engine
            .write()
            .map_err(|_| TemplateError::Unavailable)?
            .register_helper(name, Box::new(HelperAdapter(helper)));
        Ok(())
    }

    fn register_partial(&self, name: &str, source: &str) -> Result<()> {
        check_name(name)?;
        let parsed = Self::parsed(source)?;
        self.engine
            .write()
            .map_err(|_| TemplateError::Unavailable)?
            .register_template(name, parsed);
        Ok(())
    }
}

fn configure(engine: &mut Handlebars<'_>, options: &RenderOptions) -> Result<()> {
    for (name, helper) in &options.helpers {
        check_name(name)?;
        engine.register_helper(name, Box::new(HelperAdapter(helper.clone())));
    }
    for (name, source) in &options.partials {
        check_name(name)?;
        engine.register_template(name, Templates::parsed(source)?);
    }
    Ok(())
}

fn validate_partials(root: &Template, engine: &Handlebars<'_>) -> Result<()> {
    let mut pending = vec![(root, 0)];
    let mut elements = 0;
    while let Some((template, depth)) = pending.pop() {
        elements += 1 + template.elements.len();
        if depth > 64 || elements > MAX_TEMPLATE_ELEMENTS {
            return Err(TemplateError::TooLarge);
        }
        for element in &template.elements {
            match element {
                TemplateElement::HelperBlock(block) => {
                    pending.extend(
                        block
                            .template
                            .iter()
                            .chain(block.inverse.iter())
                            .map(|child| (child, depth + 1)),
                    );
                }
                TemplateElement::PartialExpression(partial)
                | TemplateElement::PartialBlock(partial) => {
                    if matches!(&partial.name, Parameter::Subexpression(_)) {
                        // A helper can choose any registered partial. Validate all
                        // possible branches without evaluating it during preflight.
                        let registered = engine.get_templates();
                        if pending.len() + elements + registered.len() > MAX_TEMPLATE_ELEMENTS {
                            return Err(TemplateError::TooLarge);
                        }
                        pending.extend(registered.values().map(|child| (child, depth + 1)));
                    } else {
                        let name = partial
                            .name
                            .as_name()
                            .or_else(|| match &partial.name {
                                Parameter::Literal(value) => value.as_str(),
                                _ => None,
                            })
                            .filter(|name| *name != INTERNAL_TEMPLATE)
                            .ok_or(TemplateError::Invalid)?;
                        pending.extend(engine.get_template(name).map(|child| (child, depth + 1)));
                    }
                    pending.extend(partial.template.iter().map(|child| (child, depth + 1)));
                }
                TemplateElement::DecoratorBlock(_) | TemplateElement::DecoratorExpression(_) => {
                    return Err(TemplateError::Invalid);
                }
                _ => {}
            }
        }
    }
    Ok(())
}

fn check_name(name: &str) -> Result<()> {
    if name.trim().is_empty() || name.contains('\0') || name.len() > 256 {
        return Err(TemplateError::Invalid);
    }
    Ok(())
}

fn render_mjml(source: String, validation: ValidationLevel) -> Result<String> {
    let parsed = mrml::parse(source).map_err(|_| TemplateError::Invalid)?;
    if validation == ValidationLevel::Strict && !parsed.warnings.is_empty() {
        return Err(TemplateError::Invalid);
    }
    let result = parsed
        .element
        .render(&Default::default())
        .map_err(|_| TemplateError::Invalid)?;
    if result.len() > MAX_RENDER {
        return Err(TemplateError::TooLarge);
    }
    Ok(result)
}

#[derive(Default)]
struct BoundedOutput {
    bytes: Vec<u8>,
    exceeded: bool,
}

impl Write for BoundedOutput {
    fn write(&mut self, chunk: &[u8]) -> io::Result<usize> {
        if chunk.len() > MAX_RENDER - self.bytes.len() {
            self.exceeded = true;
            return Err(io::Error::other("template output limit"));
        }
        self.bytes.extend_from_slice(chunk);
        Ok(chunk.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
